// Checks that a clone can actually run: Node, ffmpeg, yt-dlp, Whisper, config, and optional CLIs.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT, loadConfig, safeWhisperModel } from './lib.mjs';

function which(cmd) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '').split(/\r?\n/).find(Boolean) : null;
}

function version(cmd, args = ['-version']) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  const text = `${r.stdout || ''}${r.stderr || ''}`.split(/\r?\n/).find(Boolean) || '';
  return r.error ? null : text.slice(0, 120);
}

function line(ok, label, detail) {
  console.log(`${ok ? 'OK  ' : 'MISS'}  ${label}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

export function doctor() {
  let ok = true;
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  ok = line(nodeMajor >= 20, 'Node.js 20+', process.version) && ok;
  ok = line(Boolean(which('ffmpeg')), 'ffmpeg', version('ffmpeg') || 'install ffmpeg with the whisper filter') && ok;
  ok = line(Boolean(which('ffprobe')), 'ffprobe', version('ffprobe') || 'comes with ffmpeg') && ok;
  ok = line(Boolean(which('yt-dlp')), 'yt-dlp', version('yt-dlp', ['--version']) || 'install yt-dlp') && ok;

  const filters = spawnSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' });
  const hasWhisper = /whisper/.test(`${filters.stdout || ''}${filters.stderr || ''}`);
  ok = line(hasWhisper, 'ffmpeg whisper filter', hasWhisper ? 'available' : 'need a full ffmpeg build with whisper.cpp') && ok;

  let config;
  try {
    config = loadConfig();
    line(true, 'config.json', 'loaded');
  } catch (e) {
    ok = line(false, 'config.json', e.message) && ok;
  }

  const envFile = path.join(ROOT, '.env');
  line(fs.existsSync(envFile), '.env', fs.existsSync(envFile) ? 'present (values are not printed)' : 'copy .env.example to .env');
  const key = process.env.ELEVENLABS_API_KEY;
  const voice = process.env.ELEVENLABS_VOICE_ID;
  line(Boolean(key), 'ELEVENLABS_API_KEY', key ? 'set' : 'needed for voiceover');
  line(Boolean(voice), 'ELEVENLABS_VOICE_ID', voice ? 'set' : 'needed for voiceover');

  try {
    const model = safeWhisperModel(config?.voice?.whisperModel || 'ggml-base.en.bin');
    const modelPath = path.join(ROOT, 'tools', model);
    ok = line(fs.existsSync(modelPath), `tools/${model}`, fs.existsSync(modelPath) ? 'present' : 'run npm run setup') && ok;
  } catch (e) {
    ok = line(false, 'whisper model', e.message) && ok;
  }

  const claude = which('claude');
  const codex = which('codex');
  const gemini = which(process.platform === 'win32' ? 'gemini.cmd' : 'gemini') || which('gemini');
  line(Boolean(claude || codex || gemini), 'AI CLI (claude / codex / gemini)', [claude && 'claude', codex && 'codex', gemini && 'gemini'].filter(Boolean).join(', ') || 'install at least one');

  console.log(ok ? '\nReady enough to try a dry run. Fill .env before building an episode.' : '\nFix the MISS items above, then re-run npm run doctor.');
  return ok;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(doctor() ? 0 : 1);
}
