import { spawnSync } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { reserveBgTask } from './live-work-registry.mjs';

// PowerShell recognizes typographic quotation marks as delimiters too.
function quote(value) {
  if (/[\0\r\n]/u.test(value)) throw new Error('Invalid PowerShell literal');
  return "'" + value.replace(/['\u2018-\u201b]/gu, '$&$&') + "'";
}

// Only a single, literal invocation can authorize a rewrite. Rebuild every
// argument as data rather than pasting any of the original source into allow.
function literalInvocation(command) {
  const head = /^[ \t]*coral-cli(?=[ \t]|$)/iu.exec(command);
  if (!head || /[\0\r\n\u2018-\u201f]/u.test(command)) return null;
  const word = /[ \t]+(--input=)?(?:([a-zA-Z0-9_.:\/\\+=-]+)|'((?:[^']|'')*)'|"([^"$\x60]*)")(?=[ \t]|$)/uy;
  const args = [];
  let index = head[0].length;
  while (index < command.length) {
    word.lastIndex = index;
    const match = word.exec(command);
    if (!match) return /^[ \t]+$/u.test(command.slice(index)) ? args : null;
    args.push((match[1] ?? '') + (match[2] ?? match[3]?.replaceAll("''", "'") ?? match[4]));
    index = word.lastIndex;
  }
  return args;
}

// Windows PowerShell's legacy native argument passing can drop empty strings,
// embedded quotes and trailing backslashes in paths with spaces. Keep ordinary
// commands readable and send fragile argv through one ASCII argument to Node.
function invokeLiteral(bridge, cli, args) {
  if (!args.some((arg) => !arg || arg.includes('"') || (/\s/u.test(arg) && arg.endsWith('\\')))) {
    return ['&', cli, ...args.map(quote)].join(' ');
  }
  const restore = "process.argv.splice(2,1,...JSON.parse(Buffer.from(process.argv[2],'base64')));require('node:module').runMain()";
  const data = Buffer.from(JSON.stringify(args)).toString('base64');
  return ['&', quote(process.execPath), '-e', quote(restore), '--', quote(join(bridge, 'coral-cli')), quote(data)].join(' ');
}

// Mixed commands retain the host's permission check. Inspect them as data
// with the Windows inbox parser. Never evaluate the submitted script here.
const inspect = String.raw`
$ErrorActionPreference = 'Stop'
$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
$tokens = $errors = $null
$tree = [Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)
# The Windows parser still emits both pipelines of a PowerShell 7 && or || chain.
foreach ($err in $errors) {
  if ($err.ErrorId -ne 'InvalidEndOfLine' -or $err.Extent.Text -notin '&&','||') { exit 1 }
}
# using and param must precede all executable statements. Preserve the
# original prologue, including comments, before inserting any instrumentation.
if ($tree.UsingStatements.Count -or $tree.ParamBlock) {
  $start = if ($tree.EndBlock.Statements.Count) { $tree.EndBlock.Statements[0].Extent.StartOffset } else { $source.Length }
  [Console]::WriteLine(('body {0}' -f $start))
}
$commands = $tree.FindAll({param($n) $n -is [Management.Automation.Language.CommandAst]}, $true)
foreach ($node in $commands) {
  $words = $node.CommandElements
  if ($words[0].Extent.Text -ine 'coral-cli' -or $node.InvocationOperator -eq 'Dot') { continue }
  $wait = $words.Count -ge 3 -and $words[1].Extent.Text -ceq 'jobs' -and $words[2].Extent.Text -ceq 'wait'
  [Console]::WriteLine(('{0} {1} {2}' -f $words[0].Extent.StartOffset, [int]($node.InvocationOperator -eq 'Ampersand'), [int]$wait))
}
foreach ($node in $tree.FindAll({param($n) $n -is [Management.Automation.Language.ExitStatementAst]}, $true)) {
  $start = if ($node.Pipeline) { $node.Pipeline.Extent.StartOffset } else { $node.Extent.EndOffset }
  [Console]::WriteLine(('exit {0} {1}' -f $start, $node.Extent.EndOffset))
}
`;

function inspectScript(command) {
  if (process.platform !== 'win32') return '';
  const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', inspect], {
    input: Buffer.from(command).toString('base64'),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5_000,
  });
  return result.status === 0 ? result.stdout : null;
}

export function rewritePowerShell(command, bridge, sessionId, requiresAllow, backgroundProject) {
  if (!backgroundProject && !/coral-cli/iu.test(command)) return null;
  const args = literalInvocation(command);
  if (!args && requiresAllow) return null;

  const tree = !args && /coral-cli|\b(?:exit|using|param)\b/iu.test(command) ? inspectScript(command) : '';
  if (tree === null) return null;
  const body = Number(/^body (\d+)$/m.exec(tree)?.[1] ?? 0);
  const prologue = command.slice(0, body);
  const task = backgroundProject && reserveBgTask(backgroundProject, sessionId);
  const cli = quote(process.execPath) + ' ' + quote(join(bridge, 'coral-cli'));
  const prefix = ['$env:PATH = ' + quote(bridge + delimiter) + ' + $env:PATH'];
  if (typeof sessionId === 'string' && sessionId.length > 0) {
    prefix.push('if ($null -eq $env:CORAL_OWNER) { $env:CORAL_OWNER = ' + quote(sessionId) + ' }');
  }
  let wait = false;
  let invokesCli = !!args;
  if (args) {
    wait = args[0] === 'jobs' && args[1] === 'wait';
    command = invokeLiteral(bridge, cli, args);
  } else {
    const edits = [];
    for (const [, offset, called, waits] of tree.matchAll(/^(\d+) ([01]) ([01])$/gm)) {
      const start = Number(offset);
      if (start < body) continue;
      if (command.slice(start, start + 9).toLowerCase() !== 'coral-cli') return null;
      edits.push({ start, end: start + 9, text: (called === '1' ? '' : '& ') + cli });
      invokesCli = true;
      wait ||= waits === '1';
    }
    if (!invokesCli && !task) return null;
    // Explicit exit runs finally but does not set LASTEXITCODE. Capture its
    // operand once, only at a real exit statement (never inside string data).
    if (task) {
      for (const [, from, to] of tree.matchAll(/^exit (\d+) (\d+)$/gm)) {
        const start = Number(from);
        if (start < body) continue;
        const end = Number(to);
        if (start === end) {
          edits.push({ start, end, text: ' ($__coralCode = 0)' });
        } else {
          edits.push({ start, end: start, text: ' ($__coralCode = (' });
          edits.push({ start: end, end, text: '))' });
        }
      }
    }
    // PowerShell and JS use UTF-16 offsets. Edit right-to-left.
    for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
      command = command.slice(0, start) + text + command.slice(end);
    }
  }
  command = command.slice(body);
  if (invokesCli) command = [...prefix, command].join('\n');
  if (task) command = wrapBackground(command, task);
  if (prologue) command = prologue + '\n' + command;
  return { command, wait, autoApprove: !!args };
}

// Keep the command in the host shell. A second PowerShell process would change
// its session state, streams and cancellation semantics. Tracking is best effort.
function wrapBackground(command, task) {
  return `$__coralBase = ${quote(join(task.dir, task.id))}
$__coralLock = $__coralCode = $null
try {
  $__coralLock = [IO.File]::Open(($__coralBase + '.pslock'), 'CreateNew', 'ReadWrite', 'None')
  [IO.File]::Open(($__coralBase + '.started'), 'CreateNew').Dispose()
} catch {}
try {
${command}
  $__coralCode = if ($?) { 0 } elseif ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }
} catch {
  $__coralCode = 1
  throw
} finally {
  try {
    if ($null -ne $__coralCode) { [IO.File]::Open(($__coralBase + '.exited.' + [int]$__coralCode), 'CreateNew').Dispose() }
  } catch {}
  if ($null -ne $__coralLock) { $__coralLock.Dispose() }
}
if ($__coralCode) { exit $__coralCode }`;
}
