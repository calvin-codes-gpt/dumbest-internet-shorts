// All AI calls go through the logged-in subscription CLIs (Claude Code, Codex, Gemini CLI). No API keys.
// Providers are tried in config.ai.providers order; one that hits a usage limit / auth problem is skipped for the rest of the run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { config, log, probe, run } from './lib.mjs';
import { transcribe } from './voice.mjs';

export function parseJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : text;
  const m = body.match(/[[{][\s\S]*[\]}]/);
  if (!m) throw new Error(`Model returned no JSON:\n${text.slice(0, 1500)}`);
  return JSON.parse(m[0]);
}

const dead = new Set();
const LIMIT = /usage limit|rate limit|quota|not logged in|please run .*login|authentication|unauthori[sz]ed|credit balance|resets? at|try again at|auth method|set an auth|login required/i;

function cli(provider, prompt, { cwd, images = [], web = false, timeout = 600000 }) {
  const rel = (f) => path.relative(cwd, f).replace(/\\/g, '/');
  const opts = { cwd, input: prompt, encoding: 'utf8', timeout, maxBuffer: 1 << 26 };
  let r;
  if (provider === 'claude') {
    const tools = [images.length ? 'Read' : null, web ? 'WebSearch' : null, web ? 'WebFetch' : null].filter(Boolean);
    const args = ['-p', '--max-turns', web ? '25' : '12', ...(tools.length ? ['--allowedTools', tools.join(',')] : [])];
    if (config.ai.models.claude) args.push('--model', config.ai.models.claude);
    r = spawnSync('claude', args, opts);
    // A rejected long-lived token must not block the normal Claude login.
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN && /401|invalid bearer|oauth token|failed to authenticate/i.test(`${r.stdout}${r.stderr}`)) {
      if (!cli.warnedToken) log('CLAUDE_CODE_OAUTH_TOKEN was rejected (re-run `claude setup-token`, copy the whole token); falling back to the normal Claude login.'), (cli.warnedToken = true);
      const { CLAUDE_CODE_OAUTH_TOKEN, ...env } = process.env;
      r = spawnSync('claude', args, { ...opts, env });
    }
  } else if (provider === 'codex') {
    const out = path.join(os.tmpdir(), `codex-${process.pid}-${Date.now()}.txt`);
    const args = ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '-C', cwd, '-o', out];
    if (config.ai.models.codex) args.push('-m', config.ai.models.codex);
    if (web) args.unshift('--search');
    for (const i of images) args.push('-i', i);
    r = spawnSync('codex', args, opts);
    if (!r.error && fs.existsSync(out)) {
      r.stdout = fs.readFileSync(out, 'utf8');
      fs.rmSync(out, { force: true });
    }
  } else if (provider === 'gemini') {
    // gemini is a .cmd shim on Windows. Pass argv directly (no shell) so image names and model IDs cannot inject commands.
    const refs = images.map((i) => {
      const name = rel(i);
      if (!/^[A-Za-z0-9._/-]+$/.test(name)) throw new Error(`Unsafe image path for Gemini: ${name}`);
      return `@${name}`;
    }).join(' ');
    const model = config.ai.models.gemini;
    if (model && !/^[A-Za-z0-9._:-]+$/.test(model)) throw new Error(`Unsafe Gemini model name: ${model}`);
    const args = ['-p', `${refs} Follow the instructions given on stdin.`.trim(), '--yolo'];
    if (model) args.push('-m', model);
    const bin = process.platform === 'win32' ? 'gemini.cmd' : 'gemini';
    r = spawnSync(bin, args, opts);
  } else {
    throw new Error(`Unknown provider ${provider}`);
  }
  if (r.error) throw new Error(`${provider}: ${r.error.message}`);
  const combined = `${r.stdout || ''}\n${r.stderr || ''}`;
  if (r.status !== 0 || !(r.stdout || '').trim()) {
    const e = new Error(`${provider} exited ${r.status}: ${combined.slice(-800)}`);
    e.limit = LIMIT.test(combined);
    throw e;
  }
  return r.stdout;
}

export function ask(prompt, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const providers = opts.providers?.length ? opts.providers : config.ai.providers;
  const errors = [];
  for (const p of providers) {
    if (dead.has(p)) continue;
    try {
      return cli(p, prompt, { ...opts, cwd });
    } catch (e) {
      errors.push(e.message.split('\n')[0]);
      if (e.limit || /ENOENT/.test(e.message)) dead.add(p);
      log(`${p} failed${e.limit ? ' (limit/auth, skipping for this run)' : ''}: ${e.message.split('\n')[0].slice(0, 160)}`);
    }
  }
  throw new Error(`${NO_AI} (${providers.join(', ')}).\n${errors.join('\n')}`);
}

export const NO_AI = 'No AI provider worked';

// Quick check that at least one provider answers, so a scheduled run fails fast instead of grinding through downloads.
export function preflight() {
  return ask('Reply with exactly: OK', { cwd: os.tmpdir(), timeout: 120000 });
}

// Text-only: script writing & edit direction.
export async function write(system, user, opts = {}) {
  return ask(`${system}\n\n---\n\n${user}`, { cwd: os.tmpdir(), ...opts });
}

// Live-web research (finder).
export async function research(prompt) {
  return ask(prompt, { cwd: os.tmpdir(), web: true, timeout: 900000 });
}

// "Watching" = frame contact sheets (timestamps implied by order) + local Whisper transcript.
export async function watch(file, prompt) {
  const dir = path.dirname(file);
  const p = probe(file);
  const images = [];
  let extra;
  if (!p.isVideo) {
    images.push(file);
    extra = 'The clip is a single still image.';
  } else {
    const interval = Math.max(0.5, p.duration / 24);
    const cols = 4, rows = 3;
    for (const f of fs.readdirSync(dir)) if (/^sheet\d+\.jpg$/.test(f)) fs.rmSync(path.join(dir, f));
    run('ffmpeg', ['-y', '-v', 'error', '-i', file, '-vf',
      `fps=1/${interval.toFixed(3)},scale=480:480:force_original_aspect_ratio=decrease,pad=480:480:(ow-iw)/2:(oh-ih)/2:black,tile=${cols}x${rows}`,
      '-frames:v', '2', '-q:v', '4', path.join(dir, 'sheet%d.jpg')]);
    for (const f of fs.readdirSync(dir).filter((n) => /^sheet\d+\.jpg$/.test(n)).sort()) images.push(path.join(dir, f));
    let speech = '';
    if (p.hasAudio) {
      try {
        const words = await transcribe(file);
        const lines = [];
        for (let i = 0; i < words.length; i += 8) lines.push(`[${words[i].start.toFixed(1)}s] ${words.slice(i, i + 8).map((w) => w.text).join(' ')}`);
        speech = lines.join('\n');
      } catch (e) {
        log(`  transcript unavailable: ${e.message.split('\n')[0]}`);
      }
    }
    extra = `The clip is a ${p.duration.toFixed(1)}s video. You cannot play it, so you are given ${images.length} contact sheet image(s) of frames (${cols}x${rows} grid each, read left-to-right then top-to-bottom, one frame every ${interval.toFixed(2)}s starting at 0s; sheet1 first). Use the frame order to work out timestamps.
Local speech transcript with timestamps (speech only; music, laughter and sound effects are NOT transcribed, infer them from context and say when unsure):
${p.hasAudio ? speech || '(no speech detected)' : '(video has no audio track)'}`;
  }
  const names = images.map((i) => path.relative(dir, i).replace(/\\/g, '/'));
  return ask(`${extra}\nThe image file(s) are in the current directory: ${names.join(', ')}. Look at every one of them.\n\n${prompt}`, { cwd: dir, images });
}
