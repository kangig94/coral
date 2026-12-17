const { existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const { session_id } = JSON.parse(readFileSync(0, 'utf8'));
writeFileSync(join(__dirname, 'pending'), session_id);
renameSync(join(__dirname, 'pending'), join(__dirname, 'ready'));
const deadline = Date.now() + 90_000;
const timer = setInterval(() => {
  if (existsSync(join(__dirname, 'release'))) clearInterval(timer);
  else if (Date.now() > deadline) process.exit(2);
}, 100);
