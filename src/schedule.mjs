// Registers two Windows scheduled tasks (one per publish slot). Re-run after changing config.schedule.
// node src/schedule.mjs          create/update
// node src/schedule.mjs remove   delete them
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, config } from './lib.mjs';

const remove = process.argv[2] === 'remove';
const node = process.execPath;
if (process.platform !== 'win32') {
  console.error('npm run schedule currently registers Windows Task Scheduler jobs. On macOS/Linux, run `npm run daily -- --slot midday` from cron or launchd.');
  process.exit(1);
}
if (/["\r\n]/.test(ROOT) || /["\r\n]/.test(node)) {
  throw new Error('Project or Node path contains characters that cannot be scheduled safely.');
}
for (const [slot, s] of Object.entries(config.schedule.slots)) {
  if (!/^[A-Za-z0-9_-]+$/.test(slot)) throw new Error(`Unsafe slot name: ${slot}`);
  if (!/^\d{2}:\d{2}$/.test(s.buildAtLocal)) throw new Error(`Unsafe buildAtLocal for ${slot}`);
  const name = `DumbestShorts-${slot}`;
  const args = remove
    ? ['/Delete', '/TN', name, '/F']
    : ['/Create', '/F', '/SC', 'DAILY', '/ST', s.buildAtLocal, '/TN', name,
      '/TR', `cmd /c cd /d "${ROOT}" && "${node}" src\\daily.mjs --slot ${slot} >> "${path.join(ROOT, 'data', 'logs', 'daily.log')}" 2>&1`];
  const r = spawnSync('schtasks', args, { encoding: 'utf8' });
  console.log(`${name}: ${(r.stdout || r.stderr).trim()}`);
}
