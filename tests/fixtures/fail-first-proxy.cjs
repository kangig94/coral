// Loaded only in the temporary plugin world via NODE_OPTIONS. Leave subsequent
// acquisitions untouched so a leaked slot shows up as another local placement.
const fs = require('node:fs');
const { join } = require('node:path');
const role = process.argv[2];
const failed = join(__dirname, 'proxy-failed');
if (['--provider-guardian', '--provider-reaper', '--provider-proxy'].includes(role) && !fs.existsSync(failed)) {
  fs.appendFileSync(join(__dirname, 'attempts.jsonl'), JSON.stringify({ role, pid: process.pid }) + '\n');
  if (role === '--provider-guardian') {
    process.on('exit', (code) => fs.writeFileSync(join(__dirname, 'guardian-exit'), String(code)));
  }
  if (role === '--provider-proxy') {
    fs.writeFileSync(failed, '');
    process.exit(86);
  }
}
