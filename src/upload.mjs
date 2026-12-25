// node src/upload.mjs                 list episodes waiting for review
// node src/upload.mjs approve [dir]   package for posting (and upload if YouTube API creds exist); default = oldest pending
// node src/upload.mjs reject  [dir]   delete the episode and return its clips to the pool
//
// Default (no API): copies short.mp4 + post.txt into ready-to-post/ and opens YouTube Studio so you drag it in and paste the text.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EPISODES, ROOT, config, loadPool, readJson, savePool, writeJson, assertInside } from './lib.mjs';

const [cmd, target] = process.argv.slice(2);
const READY = path.join(ROOT, 'ready-to-post');

const pending = () => (fs.existsSync(EPISODES) ? fs.readdirSync(EPISODES) : [])
  .map((d) => path.join(EPISODES, d))
  .filter((d) => readJson(path.join(d, 'meta.json'), { uploaded: true }).uploaded === false)
  .sort();

function resolveDir() {
  if (target) {
    const dir = path.isAbsolute(target) ? target : fs.existsSync(target) ? path.resolve(target) : path.join(EPISODES, target);
    return assertInside(EPISODES, dir, 'Episode folder');
  }
  const p = pending();
  if (!p.length) throw new Error('No episodes waiting for review.');
  return p[0];
}

const fmt = (iso, tz) => new Date(iso).toLocaleString('en-GB', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' });

function packageForPosting(dir, meta) {
  const out = path.join(READY, path.basename(dir));
  fs.mkdirSync(out, { recursive: true });
  fs.copyFileSync(path.join(dir, 'short.mp4'), path.join(out, 'short.mp4'));
  fs.writeFileSync(path.join(out, 'post.txt'), `TITLE
${meta.title}

DESCRIPTION
${meta.description}

TAGS
${(meta.tags || []).join(', ')}

SCHEDULE IT FOR
${fmt(meta.publishAt, config.schedule.timeZone)} (${config.schedule.timeZone})
${fmt(meta.publishAt, 'Europe/London')} (UK)

SETTINGS
Not made for kids. ${config.upload.containsSyntheticMedia ? 'Altered/synthetic content: YES.' : 'Altered/synthetic content: only if you used an AI face clone.'}
`);
  return out;
}

async function apiUpload(dir, meta) {
  const need = ['YT_CLIENT_ID', 'YT_CLIENT_SECRET', 'YT_REFRESH_TOKEN'];
  if (need.some((k) => !process.env[k])) return null;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: process.env.YT_CLIENT_ID, client_secret: process.env.YT_CLIENT_SECRET, refresh_token: process.env.YT_REFRESH_TOKEN, grant_type: 'refresh_token' }),
  });
  const tok = (await r.json()).access_token;
  if (!tok) throw new Error('YouTube token refresh failed');
  const video = fs.readFileSync(path.join(dir, 'short.mp4'));
  const future = new Date(meta.publishAt).getTime() > Date.now() + 15 * 60000;
  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'video/mp4', 'X-Upload-Content-Length': String(video.length) },
    body: JSON.stringify({
      snippet: { title: meta.title.slice(0, 100), description: meta.description.slice(0, 4900), tags: meta.tags, categoryId: config.upload.categoryId },
      status: { privacyStatus: future ? 'private' : config.upload.privacyIfLate, ...(future ? { publishAt: meta.publishAt } : {}), selfDeclaredMadeForKids: false, containsSyntheticMedia: config.upload.containsSyntheticMedia },
    }),
  });
  if (!init.ok) throw new Error(`Upload init ${init.status}: ${await init.text()}`);
  const put = await fetch(init.headers.get('location'), { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: video });
  const j = await put.json();
  if (!put.ok) throw new Error(`Upload ${put.status}: ${JSON.stringify(j)}`);
  return j.id;
}

async function approve(dir) {
  const metaFile = path.join(dir, 'meta.json');
  const meta = readJson(metaFile);
  const id = await apiUpload(dir, meta);
  if (id) {
    writeJson(metaFile, { ...meta, uploaded: true, videoId: id, uploadedAt: new Date().toISOString() });
    console.log(`Uploaded via API: https://youtube.com/shorts/${id}`);
    return;
  }
  const out = packageForPosting(dir, meta);
  writeJson(metaFile, { ...meta, uploaded: true, packagedAt: new Date().toISOString() });
  console.log(`Ready to post: ${out}\n  short.mp4 + post.txt (title, description, tags, schedule time)\n  Schedule: ${fmt(meta.publishAt, config.schedule.timeZone)} ${config.schedule.timeZone} / ${fmt(meta.publishAt, 'Europe/London')} UK`);
  if (process.platform === 'win32') {
    spawnSync('explorer', [out]);
    spawnSync('cmd', ['/c', 'start', '', 'https://studio.youtube.com']);
  } else {
    console.log('Open YouTube Studio and upload the packaged short.mp4.');
  }
}

function reject(dir) {
  const meta = readJson(path.join(dir, 'meta.json'), {});
  const pool = loadPool();
  for (const k of meta.clips || []) if (pool[k]) pool[k].status = 'ready', delete pool[k].usedIn;
  savePool(pool);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`Rejected ${path.basename(dir)}; ${meta.clips?.length || 0} clips returned to the pool.`);
}

if (cmd === 'approve') await approve(resolveDir());
else if (cmd === 'reject') reject(resolveDir());
else {
  const p = pending();
  if (!p.length) console.log('Nothing waiting for review.');
  for (const d of p) {
    const m = readJson(path.join(d, 'meta.json'));
    console.log(`${path.basename(d)}\n  ${m.title}  (${m.mode}, ${m.duration}s, publish ${fmt(m.publishAt, 'Europe/London')} UK / ${fmt(m.publishAt, config.schedule.timeZone)} US)\n  ${path.join(d, 'short.mp4')}`);
  }
}
