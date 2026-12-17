import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import {
  CLI_BUNDLE_FILE,
  CURRENT_STRICT_BUNDLE_MANIFEST_FILE,
  LEGACY_CLI_BUNDLE_FILE,
  SUCCESSION_CAPABILITIES_FILE,
  WINDOWS_CLI_LAUNCHER,
} from '../src/infra/bundle-manifest-address.ts';

const [targetArgument, sourceArgument] = process.argv.slice(2);
if (!targetArgument) {
  throw new Error('Usage: verify-store-reset-build-contract.mjs <bundle-dir> [source-bundle-dir]');
}

const targetDir = resolve(targetArgument);
const requiredBundleFiles = [
  'coral-backend.cjs',
  'coral-sentinel.cjs',
  CLI_BUNDLE_FILE,
  LEGACY_CLI_BUNDLE_FILE,
  WINDOWS_CLI_LAUNCHER,
  'coral-claude-appserver.cjs',
  'coral-durable-wrapper.cjs',
  'package.json',
  'manifest.json',
  CURRENT_STRICT_BUNDLE_MANIFEST_FILE,
  SUCCESSION_CAPABILITIES_FILE,
];

function parseJson(bytes, label) {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(`${label} is not valid JSON.`);
  }
}

function runIdentityProbe(file) {
  const result = spawnSync(process.execPath, [join(targetDir, file), '--print-store-reset-build-identity'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.error || result.status !== 0 || result.stderr !== '') {
    throw new Error(`${file} failed its strict adjacent build-identity probe.`);
  }
  return parseJson(Buffer.from(result.stdout), `${file} identity probe`);
}

for (const file of requiredBundleFiles) {
  readFileSync(join(targetDir, file));
}
if (!readFileSync(join(targetDir, 'coral-backend.cjs')).includes(Buffer.from('coral-durable-wrapper.cjs'))) {
  throw new Error('Backend bundle does not resolve the adjacent durable wrapper artifact.');
}

const manifestBytes = readFileSync(join(targetDir, CURRENT_STRICT_BUNDLE_MANIFEST_FILE));
const manifest = parseJson(manifestBytes, `${basename(targetDir)}/${CURRENT_STRICT_BUNDLE_MANIFEST_FILE}`);
const identities = [
  runIdentityProbe('coral-backend.cjs'),
  runIdentityProbe(CLI_BUNDLE_FILE),
  runIdentityProbe('coral-claude-appserver.cjs'),
];
if (process.platform === 'win32') {
  for (const [shell, args] of [
    ['cmd.exe', ['/d', '/c']],
    ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command']],
    ['pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command']],
  ]) {
    const result = spawnSync(shell, [...args, 'coral-cli --print-store-reset-build-identity'], {
      env: { ...process.env, PATH: `${targetDir};${process.env.PATH}` },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    });
    if (result.error || result.status !== 0 || result.stderr !== '') {
      throw new Error(`${shell} failed to run ${WINDOWS_CLI_LAUNCHER}: ${result.error ?? result.stderr}`);
    }
    identities.push(parseJson(Buffer.from(result.stdout), `${shell} CLI identity probe`));
  }
}
// Field-wise, not `JSON.stringify` — the probe returns a schema-parsed object, so its key order follows the
// Zod declaration while the manifest's follows the build script. Key order was never part of the identity
// contract, and comparing serialized text made an unrelated schema edit look like a build mismatch.
function identityMismatch(identity) {
  const identityKeys = Object.keys(identity).sort();
  const manifestKeys = Object.keys(manifest).sort();
  if (identityKeys.join(',') !== manifestKeys.join(',')) {
    return true;
  }
  return identityKeys.some((key) => identity[key] !== manifest[key]);
}

for (const identity of identities) {
  if (identityMismatch(identity)) {
    throw new Error('Executing bundle identity does not equal its adjacent manifest.');
  }
}

function bundleHash(file) {
  return createHash('sha256')
    .update(readFileSync(join(targetDir, file)))
    .digest('hex')
    .slice(0, 16);
}

for (const [file, field] of [
  ['coral-backend.cjs', 'bundleHash'],
  [CLI_BUNDLE_FILE, 'cliBundleHash'],
  [LEGACY_CLI_BUNDLE_FILE, 'cliBundleHash'],
  ['coral-claude-appserver.cjs', 'claudeAppserverBundleHash'],
  ['coral-durable-wrapper.cjs', 'durableWrapperBundleHash'],
]) {
  if (manifest[field] !== bundleHash(file)) {
    throw new Error(`Adjacent manifest ${field} does not match ${file}.`);
  }
}

if (sourceArgument) {
  const sourceDir = resolve(sourceArgument);
  for (const file of requiredBundleFiles) {
    if (!readFileSync(join(targetDir, file)).equals(readFileSync(join(sourceDir, file)))) {
      throw new Error(`Release ${file} is not byte-for-byte identical to the ordinary build artifact.`);
    }
  }
}

// npm run supplies its JS entry point. Direct Windows invocations can use the npm bundled with Node.
const npmCli =
  process.env.npm_execpath ??
  (process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : undefined);
const packArgs = ['pack', '--dry-run', '--json'];
const pack = spawnSync(npmCli ? process.execPath : 'npm', npmCli ? [npmCli, ...packArgs] : packArgs, {
  cwd: process.cwd(),
  encoding: 'utf8',
  timeout: 30_000,
});
if (pack.error) throw pack.error;
if (pack.status !== 0) {
  throw new Error(`npm pack --dry-run failed while verifying the package surface: ${pack.stderr.trim()}`);
}
const packResult = parseJson(Buffer.from(pack.stdout), 'npm pack --dry-run output');
const packagedFiles = Array.isArray(packResult) ? packResult[0]?.files : null;
if (!Array.isArray(packagedFiles)) {
  throw new Error('npm pack --dry-run did not return a file list.');
}
const bridgeAllowlist = new Set(requiredBundleFiles.map((file) => `clients/bridge/${file}`));
const rootAllowlist = new Set(['LICENSE', 'README.md', 'README.ko.md', 'package.json']);
const packageManifest = parseJson(readFileSync('package.json'), 'package.json');
if (!packageManifest.files?.includes('clients/bridge/coral-durable-wrapper.cjs')) {
  throw new Error('Package manifest does not include the durable wrapper artifact.');
}
if (!packageManifest.files?.includes(`clients/bridge/${SUCCESSION_CAPABILITIES_FILE}`)) {
  throw new Error('Package manifest does not include the succession capability declaration.');
}
if (!packageManifest.files?.includes('clients/bridge/manifest.v*.json')) {
  throw new Error('Package manifest does not include versioned strict bundle manifests.');
}
// dist/ imports these hook modules by relative path, so they must ship beside it.
const sharedHookAllowlist = new Set(packageManifest.files.filter((file) => file.startsWith('clients/hooks/lib/')));
for (const entry of packagedFiles) {
  const path = typeof entry?.path === 'string' ? entry.path.replaceAll('\\', '/') : '';
  if (
    !rootAllowlist.has(path) &&
    !path.startsWith('dist/') &&
    !bridgeAllowlist.has(path) &&
    !sharedHookAllowlist.has(path)
  ) {
    throw new Error(`Unexpected packaged file: ${path || '<invalid>'}`);
  }
  if (path.startsWith('clients/build/')) {
    throw new Error('Ordinary build artifacts must not be packaged.');
  }
}
for (const expected of bridgeAllowlist) {
  if (existsSync(expected) && !packagedFiles.some((entry) => entry?.path?.replaceAll('\\', '/') === expected)) {
    throw new Error(`Required packaged file is missing: ${expected}`);
  }
}

console.log(`Verified store-reset build contract in ${targetDir}`);
