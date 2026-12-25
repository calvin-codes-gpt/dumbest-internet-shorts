import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA = path.join(ROOT, 'data');
export const CLIPS = path.join(DATA, 'clips');
export const EPISODES = path.join(ROOT, 'episodes');
export const ASSETS = path.join(ROOT, 'assets');

const COOKIE_BROWSERS = new Set(['brave', 'chrome', 'chromium', 'edge', 'firefox', 'opera', 'safari', 'vivaldi', 'whale']);

export function ensureLocalFile(exampleName, localName) {
  const local = path.join(ROOT, localName);
  const example = path.join(ROOT, exampleName);
  if (!fs.existsSync(local) && fs.existsSync(example)) fs.copyFileSync(example, local);
  return local;
}

export function loadConfig() {
  const file = ensureLocalFile('config.example.json', 'config.json');
  if (!fs.existsSync(file)) {
    throw new Error('Missing config.json. Copy config.example.json to config.json, then edit it.');
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function isInside(parent, child) {
  const root = path.resolve(parent);
  const target = path.resolve(child);
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function assertInside(parent, child, label = 'path') {
  if (!isInside(parent, child)) throw new Error(`${label} must stay inside ${parent}`);
  return path.resolve(child);
}

export function assertHttpUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Only http(s) URLs are allowed: ${url}`);
  }
  return parsed;
}

export function safeWhisperModel(name) {
  const base = path.basename(String(name || ''));
  if (!/^ggml-[A-Za-z0-9._-]+\.bin$/.test(base)) {
    throw new Error(`Unsafe Whisper model name: ${name}`);
  }
  return base;
}

export function safeWhisperLanguage(lang) {
  const v = String(lang || 'en');
  if (!/^[a-z]{2,3}$/.test(v) && v !== 'auto') throw new Error(`Unsafe Whisper language: ${lang}`);
  return v;
}

export function safeVoiceId(id) {
  const v = String(id || '');
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(v)) throw new Error('ELEVENLABS_VOICE_ID looks invalid');
  return v;
}

// The project's .env wins over Windows environment variables (loadEnvFile alone would let a stale system variable override it).
if (fs.existsSync(path.join(ROOT, '.env'))) {
  for (const [k, v] of Object.entries(parseEnv(fs.readFileSync(path.join(ROOT, '.env'), 'utf8')))) {
    if (v !== '') process.env[k] = v;
    else if (k === 'CLAUDE_CODE_OAUTH_TOKEN') delete process.env[k];
  }
}
for (const k of Object.keys(process.env)) if (process.env[k] === '') delete process.env[k];
if (process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.CLAUDE_CODE_OAUTH_TOKEN.startsWith('sk-ant-')) {
  console.warn('CLAUDE_CODE_OAUTH_TOKEN in .env does not look valid (should start with sk-ant-); ignoring it and using the normal Claude login. Re-run `claude setup-token` and paste the whole token.');
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
}

export const config = loadConfig();

export const UA = 'dumbest-internet-shorts/1.0 (open-source research script)';

export function readJson(file, fallback) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

export function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name} in .env`);
  return v;
}

export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} failed:\n${(r.stderr || r.stdout || '').slice(-3000)}`);
  return r.stdout;
}

export function probe(file) {
  const j = JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]));
  const duration = Number(j.format?.duration || 0);
  const v = j.streams.find((s) => s.codec_type === 'video');
  return {
    duration,
    hasAudio: j.streams.some((s) => s.codec_type === 'audio'),
    isVideo: Boolean(v) && duration > 0.5 && !/^(png|mjpeg|webp|bmp)$/.test(v.codec_name),
  };
}

export function ytdlpArgs() {
  // yt-dlp only enables Deno by default; YouTube needs a JS runtime, so point it at Node.
  const browser = config.ytdlpCookiesBrowser;
  if (!browser) return ['--js-runtimes', 'node'];
  const name = String(browser).toLowerCase();
  if (!COOKIE_BROWSERS.has(name)) {
    throw new Error(`Unsupported ytdlpCookiesBrowser "${browser}". Use one of: ${[...COOKIE_BROWSERS].join(', ')}`);
  }
  return ['--js-runtimes', 'node', '--cookies-from-browser', name];
}

export async function getJson(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { 'User-Agent': UA, ...(init.headers || {}) } });
  if (!res.ok) throw new Error(`${res.status} ${url}\n${(await res.text()).slice(0, 500)}`);
  return res.json();
}

export function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'item';
}

export function log(...a) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
}

// Pool: every clip ever found, keyed by "extractor:id". Status: found -> ready | rejected | failed -> used.
// "used" is permanent, so nothing is ever posted twice.
const POOL = path.join(DATA, 'pool.json');
export const loadPool = () => readJson(POOL, {});
export const savePool = (pool) => writeJson(POOL, pool);

export function normalizeUrl(u) {
  try {
    const x = new URL(u);
    x.hash = '';
    for (const k of [...x.searchParams.keys()]) if (/^(utm_|si$|s$|t$|igsh|mibextid|fbclid|ref)/.test(k)) x.searchParams.delete(k);
    return `${x.hostname.replace(/^(www|m|mobile|old)\./, '')}${x.pathname.replace(/\/$/, '')}${x.search}`.toLowerCase();
  } catch {
    return u.trim().toLowerCase();
  }
}

// Wall-clock time in an IANA zone -> UTC Date (handles US daylight saving).
export function zonedToUtc(dateStr, timeStr, timeZone) {
  const guess = new Date(`${dateStr}T${timeStr}:00Z`);
  const offsetMin = (d) => {
    const s = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(d).find((p) => p.type === 'timeZoneName').value;
    const m = s.match(/GMT([+-])(\d{2}):?(\d{2})?/);
    return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0)) : 0;
  };
  return new Date(guess.getTime() - offsetMin(guess) * 60000);
}

// Next future publish time for a slot name from config.schedule.slots.
export function nextSlotTime(slotName, after = new Date()) {
  const slot = config.schedule.slots[slotName];
  if (!slot) throw new Error(`Unknown slot "${slotName}"`);
  for (let i = 0; i < 3; i++) {
    const d = new Date(after.getTime() + i * 86400000);
    const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: config.schedule.timeZone }).format(d);
    const t = zonedToUtc(ymd, slot.publish, config.schedule.timeZone);
    if (t.getTime() > after.getTime() + 20 * 60000) return t;
  }
  throw new Error('No slot found');
}

export function notify(title, body) {
  if (process.platform !== 'win32') {
    log(`${title}: ${body}`);
    return;
  }
  const ps = `
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$t = $x.GetElementsByTagName('text'); $t.Item(0).InnerText = $env:DIS_TOAST_TITLE; $t.Item(1).InnerText = $env:DIS_TOAST_BODY
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Dumbest Internet Shorts').Show([Windows.UI.Notifications.ToastNotification]::new($x))`;
  spawnSync('powershell', ['-NoProfile', '-Command', ps], {
    env: { ...process.env, DIS_TOAST_TITLE: String(title || ''), DIS_TOAST_BODY: String(body || '') },
  });
}

