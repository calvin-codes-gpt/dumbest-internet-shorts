// First-run helper: copies local templates, creates folders, downloads the Whisper model.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, ensureLocalFile, log } from './lib.mjs';

const WHISPER = {
  file: 'ggml-base.en.bin',
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin',
  sha256: 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
};

const REACTION_DIRS = ['idle', 'talk', 'laugh', 'shock', 'cringe', 'confused', 'facepalm'];

function copyIfMissing(example, local) {
  const dest = path.join(ROOT, local);
  if (fs.existsSync(dest)) {
    log(`keep ${local}`);
    return;
  }
  ensureLocalFile(example, local);
  log(`created ${local} from ${example}`);
}

async function downloadWhisper() {
  const tools = path.join(ROOT, 'tools');
  fs.mkdirSync(tools, { recursive: true });
  const dest = path.join(tools, WHISPER.file);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1_000_000) {
    log(`keep tools/${WHISPER.file}`);
    return;
  }
  log(`downloading Whisper model (~148 MB) from Hugging Face...`);
  const res = await fetch(WHISPER.url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Whisper download failed: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  if (hash !== WHISPER.sha256) throw new Error(`Whisper checksum mismatch: ${hash}`);
  fs.writeFileSync(dest, buf);
  log(`saved tools/${WHISPER.file}`);
}

export async function setup() {
  copyIfMissing('.env.example', '.env');
  copyIfMissing('config.example.json', 'config.json');
  copyIfMissing('inbox.example.txt', 'inbox.txt');
  for (const dir of ['data', 'data/logs', 'data/clips', 'episodes', 'ready-to-post', 'tools', 'assets/.cache', 'assets/sfx/custom', 'assets/music']) {
    fs.mkdirSync(path.join(ROOT, dir), { recursive: true });
  }
  for (const mood of REACTION_DIRS) fs.mkdirSync(path.join(ROOT, 'assets', 'reactions', mood), { recursive: true });
  await downloadWhisper();
  log('setup complete. Next: edit .env, then run npm run doctor');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await setup();
}
