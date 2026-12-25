// What the scheduled task runs twice a day: find -> analyze -> build the next episode -> notify for review.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DATA, log, notify } from './lib.mjs';
import { preflight } from './ai.mjs';
import { find } from './find.mjs';
import { analyze } from './analyze.mjs';
import { buildEpisode } from './episode.mjs';

const { values } = parseArgs({ options: { slot: { type: 'string', default: 'midday' } } });
fs.mkdirSync(path.join(DATA, 'logs'), { recursive: true });

try {
  log(`=== daily run for ${values.slot} slot`);
  await preflight();
  await find();
  await analyze();
  const dir = await buildEpisode({ slot: values.slot });
  if (dir) notify('Short ready for review', `${path.basename(dir)} - run "npm run review"`);
  else notify('Not enough clips yet', 'Add links to inbox.txt or wait for the next find run.');
} catch (e) {
  log(`FAILED: ${e.stack || e.message}`);
  notify('Shorts pipeline failed', e.message.split('\n')[0].slice(0, 120));
  process.exitCode = 1;
}
