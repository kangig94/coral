import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));

execFileSync(process.execPath, [tsc, '-p', 'tsconfig/simulation.json'], { stdio: 'inherit' });
execFileSync(process.execPath, ['scripts/verify-simulation-sealing.mjs'], { stdio: 'inherit' });
