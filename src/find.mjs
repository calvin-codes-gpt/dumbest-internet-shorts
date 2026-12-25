// Finds new candidate clips and adds them to data/pool.json (never re-adds anything seen before).
// Sources: inbox.txt (your own / Grok-app finds, prioritised), web research via your Claude/Codex/Gemini subscription,
// and a YouTube Shorts search through yt-dlp. No API keys.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseJson, research } from './ai.mjs';
import { ROOT, config, loadPool, log, normalizeUrl, run, savePool, ytdlpArgs, assertHttpUrl, ensureLocalFile } from './lib.mjs';

const TASTE = `What we want: things people posted for laughs or that went viral for being dumb, from any era and any site (X, Facebook, TikTok, Reddit, Instagram, YouTube, old Vines, early-2000s internet).
Each must be at least one of: genuinely funny, thought-provoking, weirdly interesting, relevant again right now, or eerily similar to something big from the past.
Especially wanted: sloppy AI-generated posts that fooled people (melted hands, fake "historical photos", engagement-bait AI images, impossible physics), epic fails, baffling inventions, cringe ads, confidently wrong viral posts.
Avoid: anything overly enraging, gore, real tragedies, cruelty to people or animals, minors in embarrassing situations, sexual content, political rage-bait, or anything where viewers would ask "why would you show this?".
Only return direct links to an individual post/video (youtube.com/watch or /shorts, x.com/.../status/..., tiktok.com/@.../video/..., reddit.com/r/.../comments/..., facebook.com/.../videos/... or reel, instagram reel, or a direct .jpg/.png). Never profiles, articles, or search pages. Only return links you actually saw in search results; never invent or guess a URL.`;

const FOCUS = [
  'sloppy AI-generated images or videos going viral on Facebook and X recently that people believed were real',
  'the funniest viral fail or "why would you do that" videos from the last few days',
  'classic Vine-era and early YouTube clips that are still hilarious and are being reshared again now',
  'old internet posts, ads or news clips that are suddenly relevant again because of something in the news this week',
  'absurd inventions, cursed products and baffling life hacks going viral right now',
  'confidently wrong viral posts and AI chatbot fails people are laughing at this week',
];

const halfDay = Math.floor(Date.now() / 43200000);
const LIST_FORMAT = `Return ONLY a JSON array (no prose) of up to ${config.find.perSource} objects: {"url": string, "platform": string, "why": string (one line: why it's funny/interesting), "era": "new" | "old"}.`;

async function fromResearch() {
  if (!config.find.webResearch) return [];
  const out = [];
  for (const focus of [FOCUS[halfDay % FOCUS.length], FOCUS[(halfDay + 3) % FOCUS.length]]) {
    const text = await research(`Today is ${new Date().toDateString()}. Use web search to find ${config.find.perSource} posts: ${focus}.\n\n${TASTE}\n\n${LIST_FORMAT}`);
    out.push(...parseJson(text).map((c) => ({ ...c, foundBy: 'research' })));
  }
  return out;
}

function fromYoutubeSearch() {
  const out = [];
  for (const q of config.find.youtubeQueries) {
    try {
      const lines = run('yt-dlp', [...ytdlpArgs(), '--flat-playlist', '--dump-json', '--no-warnings', `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&sp=CAMSBAgDEAE%253D`, '--playlist-end', String(config.find.youtubePerQuery)], { timeout: 120000 }).split('\n').filter(Boolean);
      for (const l of lines) {
        const e = JSON.parse(l);
        if ((e.view_count || 0) < config.find.youtubeMinViews || (e.duration || 0) > config.find.maxSeconds) continue;
        out.push({ url: e.url || `https://www.youtube.com/watch?v=${e.id}`, platform: 'youtube', why: e.title, era: 'new', foundBy: 'youtube-search' });
      }
    } catch (e) {
      log(`youtube "${q}": ${e.message.split('\n')[0].slice(0, 100)}`);
    }
  }
  return out;
}

function fromInbox() {
  const file = ensureLocalFile('inbox.example.txt', 'inbox.txt');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .map((l) => l.split('|').map((s) => s.trim()))
    .filter(([u]) => /^https?:\/\//.test(u || ''))
    .flatMap(([url, why]) => {
      try {
        assertHttpUrl(url);
        return [{ url, why: why || '', platform: new URL(url).hostname, era: 'unknown', foundBy: 'inbox', priority: true }];
      } catch (e) {
        log(`skip inbox ${url}: ${e.message}`);
        return [];
      }
    });
}

function inspect(url) {
  assertHttpUrl(url);
  if (/\.(jpe?g|png|webp)(\?|$)/i.test(url)) return { key: `image:${normalizeUrl(url)}`, title: '', uploader: new URL(url).hostname, duration: 0, isImage: true };
  const j = JSON.parse(run('yt-dlp', [...ytdlpArgs(), '--dump-single-json', '--no-playlist', '--skip-download', '--no-warnings', url], { timeout: 90000 }));
  const e = j.entries?.[0] || j;
  return {
    key: `${(e.extractor_key || e.extractor || 'web').toLowerCase()}:${e.id}`,
    title: [e.title, e.description].filter(Boolean).join(' / ').slice(0, 500),
    uploader: e.uploader || e.channel || e.uploader_id || 'unknown',
    duration: Number(e.duration || 0),
    uploadDate: e.upload_date || null,
    views: e.view_count || null,
    webpage: e.webpage_url || url,
  };
}

export async function find() {
  const pool = loadPool();
  const seenUrls = new Set(Object.values(pool).flatMap((c) => [normalizeUrl(c.url), c.webpage && normalizeUrl(c.webpage)]).filter(Boolean));
  const raw = [];
  for (const [name, fn] of [['inbox', fromInbox], ['research', fromResearch], ['youtube-search', fromYoutubeSearch]]) {
    try {
      const got = await fn();
      log(`${name}: ${got.length} links`);
      raw.push(...got);
    } catch (e) {
      log(`${name} failed: ${e.message.split('\n')[0]}`);
    }
  }

  let added = 0;
  for (const c of raw) {
    if (!c?.url || seenUrls.has(normalizeUrl(c.url))) continue;
    seenUrls.add(normalizeUrl(c.url));
    try {
      const info = inspect(c.url);
      if (pool[info.key]) continue;
      if (!info.isImage && (info.duration < config.find.minSeconds || info.duration > config.find.maxSeconds)) continue;
      pool[info.key] = { ...c, ...info, status: 'found', foundAt: new Date().toISOString() };
      added++;
      log(`+ ${info.key}  ${(c.why || info.title).slice(0, 80)}`);
    } catch (e) {
      log(`skip ${c.url}: ${e.message.split('\n').filter(Boolean).pop()?.slice(0, 120)}`);
    }
  }
  savePool(pool);
  log(`find: ${added} new clips added (${Object.values(pool).filter((c) => c.status === 'found').length} waiting for analysis)`);
  return added;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await find();

