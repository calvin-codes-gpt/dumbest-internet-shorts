// Syntax-checks every source file. Does not call paid APIs or post anything.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './lib.mjs';

const files = fs.readdirSync(path.join(ROOT, 'src')).filter((f) => f.endsWith('.mjs')).sort();
let failed = 0;
for (const file of files) {
  const r = spawnSync(process.execPath, ['--check', path.join(ROOT, 'src', file)], { encoding: 'utf8' });
  if (r.status === 0) console.log(`OK    src/${file}`);
  else {
    failed++;
    console.error(`FAIL  src/${file}\n${r.stderr || r.stdout}`);
  }
}
if (failed) process.exit(1);
console.log(`\n${files.length} files passed syntax check.`);
