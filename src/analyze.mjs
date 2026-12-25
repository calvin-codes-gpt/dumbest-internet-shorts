// Downloads each "found" clip and has the watcher model describe it.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { NO_AI, parseJson, watch } from './ai.mjs';
import { CLIPS, config, loadPool, log, probe, run, savePool, slug, ytdlpArgs, assertHttpUrl } from './lib.mjs';

function prompt(c, usedSummaries) {
  return `You are the researcher for a YouTube Shorts channel that reacts to the dumbest, funniest and weirdest things on the internet (old and new, including sloppy AI posts).
Watch AND listen to this entire clip carefully. Then report exactly what happens so a separate writer, who cannot see it, can script commentary.

Context we have: posted by ${c.uploader} on ${c.platform || c.extractor || 'unknown'}${c.uploadDate ? `, ${c.uploadDate}` : ''}. Caption/title: ${c.title || 'none'}. Why it was picked: ${c.why || 'n/a'}.

Channel taste: keep it if it is funny, thought-provoking, weirdly interesting, relevant again, or mirrors something big from history (if so, name the parallel).
Reject it ("verdict":"skip") if it is overly enraging, gory, a real tragedy, cruel to people or animals, sexual, embarrasses a minor, political rage-bait, low quality/unwatchable, or the kind of thing viewers would ask "why would you show this?".
If it is something HUGE that everyone is talking about, set "huge": true (the host will record a personal reaction instead of auto-posting).

Recently used clips (if this is the same content, even re-uploaded or re-cut, set "isRepeat": true):
${usedSummaries.length ? usedSummaries.map((s) => `- ${s}`).join('\n') : '- none yet'}

Return ONLY JSON:
{
  "summary": "one line a person could recognise this clip by",
  "whatHappens": [{"t": seconds, "event": "precise description of what is seen and heard"}],
  "speech": "verbatim transcript of any important speech or on-screen text, else empty",
  "hasSpeech": boolean,
  "hasBakedCaptions": boolean (true if the video already has large readable captions/subtitles baked onto the screen),
  "audioIsKey": boolean (true if the original audio/dialogue/sound IS the joke and must not be talked over),
  "category": "ai_slop" | "fail" | "cringe" | "absurd" | "historic" | "wholesome_dumb" | "other",
  "aiTells": ["specific signs it is AI-generated, if any"],
  "funny": 1-10, "interesting": 1-10, "energy": 1-10,
  "vibe": ["2-4 short vibe tags, e.g. chaotic, deadpan, wholesome, cringe, unhinged, eerie"],
  "bestIn": seconds, "bestOut": seconds (the tightest strong cut, drop dead air; for an image use 0 and ${config.edit.imageSeconds}),
  "peak": seconds (the single juiciest moment between bestIn and bestOut, where a looped edit could start),
  "reactions": [{"t": seconds, "mood": "laugh" | "shock" | "cringe" | "confused" | "facepalm" | "idle"}],
  "historicalParallel": "a real, accurate parallel from history if one genuinely fits, else empty",
  "storyPotential": 1-10 (could this carry a longer single-story short?),
  "scriptIdeas": ["3-5 open-ended angles, jokes or questions to steer the writer, not finished lines"],
  "verdict": "use" | "skip", "skipReason": "", "huge": boolean, "isRepeat": boolean
}`;
}

function download(c, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const existing = fs.readdirSync(dir).find((n) => n.startsWith('source.') && !n.endsWith('.json') && !n.endsWith('.part'));
  if (existing) return path.join(dir, existing);
  if (c.isImage) {
    assertHttpUrl(c.url);
    return fetch(c.url, { redirect: 'follow', signal: AbortSignal.timeout(60000) }).then(async (r) => {
      if (!r.ok) throw new Error(`image ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 25_000_000) throw new Error('image is larger than 25 MB');
      const ext = (c.url.split('?')[0].match(/\.(jpe?g|png|webp)$/i)?.[1] || 'jpg').toLowerCase();
      const f = path.join(dir, `source.${ext}`);
      fs.writeFileSync(f, buf);
      return f;
    });
  }
  const mediaUrl = c.webpage || c.url;
  assertHttpUrl(mediaUrl);
  run('yt-dlp', [...ytdlpArgs(), '-f', 'bv*[height<=1920][ext=mp4]+ba[ext=m4a]/bv*[height<=1920]+ba/b', '--merge-output-format', 'mp4', '--no-playlist', '--max-filesize', '300M', '-o', 'source.%(ext)s', mediaUrl], { cwd: dir, timeout: 600000 });
  const f = fs.readdirSync(dir).find((n) => n.startsWith('source.') && !n.endsWith('.json') && !n.endsWith('.part'));
  if (!f) throw new Error('download produced no file');
  return path.join(dir, f);
}

export async function analyze(limit = config.analyze.perRun) {
  const pool = loadPool();
  const used = Object.values(pool).filter((c) => c.status === 'used' && c.analysis?.summary).slice(-150).map((c) => c.analysis.summary);
  const todo = Object.entries(pool)
    .filter(([, c]) => c.status === 'found')
    .sort(([, a], [, b]) => (b.priority ? 1 : 0) - (a.priority ? 1 : 0))
    .slice(0, limit);

  for (const [key, c] of todo) {
    const dir = path.join(CLIPS, slug(key));
    try {
      const file = await download(c, dir);
      const p = probe(file);
      log(`analyzing ${key} (${p.isVideo ? `${p.duration.toFixed(1)}s video` : 'image'})`);
      const a = parseJson(await watch(file, prompt(c, used)));
      const dur = p.isVideo ? p.duration : config.edit.imageSeconds;
      a.bestIn = Math.max(0, Math.min(Number(a.bestIn) || 0, dur - 1));
      a.bestOut = Math.min(dur, Math.max(Number(a.bestOut) || dur, a.bestIn + 1));
      a.peak = Math.min(a.bestOut - 0.5, Math.max(a.bestIn + 0.5, Number(a.peak) || (a.bestIn + a.bestOut) / 2));
      Object.assign(c, { file, isVideo: p.isVideo, hasAudio: p.hasAudio, duration: p.duration, analysis: a, analyzedAt: new Date().toISOString() });
      if (a.isRepeat) c.status = 'rejected', c.rejectReason = 'repeat';
      else if (a.huge) c.status = 'huge', log(`  HUGE story flagged for a personal reaction: ${a.summary}`);
      else if (a.verdict === 'skip') c.status = 'rejected', c.rejectReason = a.skipReason;
      else c.status = 'ready', used.push(a.summary);
      log(`  -> ${c.status}: ${a.summary}`);
    } catch (e) {
      if (e.message.startsWith(NO_AI)) {
        // The AI was unavailable, not the clip: keep it for the next run and stop wasting downloads.
        log(`  AI unavailable, leaving ${key} for the next run and stopping`);
        savePool(pool);
        throw e;
      }
      c.status = 'failed';
      c.error = e.message.slice(0, 400);
      log(`  failed: ${e.message.split('\n')[0]}`);
    }
    savePool(pool);
  }
  return todo.length;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await analyze(Number(process.argv[2]) || undefined);
