import { spawnSync } from 'node:child_process';
import { delimiter, join } from 'node:path';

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
  const word = /[ \t]+(?:([a-zA-Z0-9_.:\/\\+-]+)|'((?:[^']|'')*)'|"([^"$\x60]*)")(?=[ \t]|$)/uy;
  const args = [];
  let index = head[0].length;
  while (index < command.length) {
    word.lastIndex = index;
    const match = word.exec(command);
    if (!match) return /^[ \t]+$/u.test(command.slice(index)) ? args : null;
    args.push(match[1] ?? match[2]?.replaceAll("''", "'") ?? match[3]);
    index = word.lastIndex;
  }
  return args;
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
$commands = $tree.FindAll({param($n) $n -is [Management.Automation.Language.CommandAst]}, $true)
foreach ($node in $commands) {
  $words = $node.CommandElements
  if ($words[0].Extent.Text -ine 'coral-cli' -or $node.InvocationOperator -eq 'Dot') { continue }
  $wait = $words.Count -ge 3 -and $words[1].Extent.Text -ceq 'jobs' -and $words[2].Extent.Text -ceq 'wait'
  [Console]::WriteLine(('{0} {1} {2}' -f $words[0].Extent.StartOffset, [int]($node.InvocationOperator -eq 'Ampersand'), [int]$wait))
}
`;

function commandPositions(command) {
  if (process.platform !== 'win32') return [];
  const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', inspect], {
    input: Buffer.from(command).toString('base64'),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 1500,
  });
  if (result.status !== 0) return [];
  return Array.from(result.stdout.matchAll(/^(\d+) ([01]) ([01])$/gm), ([, start, called, wait]) => ({
    start: Number(start), called: called === '1', wait: wait === '1',
  }));
}

export function rewritePowerShell(command, bridge, sessionId, requiresAllow) {
  if (!/coral-cli/iu.test(command)) return null;
  const args = literalInvocation(command);
  if (!args && requiresAllow) return null;

  const cli = quote(process.execPath) + ' ' + quote(join(bridge, 'coral-cli'));
  const prefix = ['$env:PATH = ' + quote(bridge + delimiter) + ' + $env:PATH'];
  if (typeof sessionId === 'string' && sessionId.length > 0) {
    prefix.push('if ($null -eq $env:CORAL_OWNER) { $env:CORAL_OWNER = ' + quote(sessionId) + ' }');
  }
  let wait = false;
  if (args) {
    wait = args[0] === 'jobs' && args[1] === 'wait';
    command = ['&', cli, ...args.map(quote)].join(' ');
  } else {
    const positions = commandPositions(command);
    if (!positions.length) return null;
    // UTF-16 offsets match JavaScript strings. Edit right-to-left so each
    // replacement still refers to the original command, including nested calls.
    for (const position of positions.reverse()) {
      const { start, called } = position;
      if (command.slice(start, start + 9).toLowerCase() !== 'coral-cli') return null;
      command = command.slice(0, start) + (called ? '' : '& ') + cli + command.slice(start + 9);
      wait ||= position.wait;
    }
  }
  return { command: [...prefix, command].join('\n'), wait, autoApprove: !!args };
}
