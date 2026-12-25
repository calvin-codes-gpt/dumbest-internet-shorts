// Cheap, zero-ElevenLabs re-render CLI for iterating on edit quality without spending voice credits.
// Reuses existing vo-*.mp3, meta.json, clips from data/pool.json, and edit-plan.json (if present).
//
// Usage:
//   npm run rerender -- <episodeDir>                  renders short-v2.mp4 beside short.mp4
//   npm run rerender -- <episodeDir> --out short-v3.mp4
//   npm run rerender -- <episodeDir> --replace        overwrites short.mp4
//   npm run rerender -- <episodeDir> --direct         asks AI Edit Director to create/refresh edit-plan.json
//   npm run rerender -- <episodeDir> --fresh          ignores existing edit-plan.json and builds a fresh plan
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { EPISODES, ROOT, config, loadPool, log, probe, readJson, run, writeJson, assertInside, safeWhisperModel, safeWhisperLanguage } from './lib.mjs';
import { directEpisode, findCleanLoopCut, loadClipTranscript, validateAndEnrichPlan } from './director.mjs';
import { renderEpisode } from './render.mjs';

const PLATFORM = { twitter: 'X', facebook: 'Facebook', tiktok: 'TikTok', reddit: 'Reddit', youtube: 'YouTube', instagram: 'Instagram', vine: 'Vine', image: 'the web' };

function resolveEpisodeDir(arg) {
  if (!arg) {
    const all = fs.existsSync(EPISODES)
      ? fs.readdirSync(EPISODES).map((d) => path.join(EPISODES, d)).filter((d) => fs.existsSync(path.join(d, 'meta.json'))).sort()
      : [];
    if (!all.length) throw new Error('No episodes found in episodes/. Pass an episode folder path.');
    return all.at(-1);
  }
  const candidates = [
    path.isAbsolute(arg) ? arg : null,
    fs.existsSync(path.resolve(arg)) ? path.resolve(arg) : null,
    path.join(EPISODES, arg),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return assertInside(EPISODES, dir, 'Episode folder');
  }
  throw new Error(`Episode directory not found: ${arg}`);
}

const srtTime = (s) => {
  const [h, m, rest] = s.split(':');
  const [sec, ms] = rest.split(',');
  return Number(h) * 3600 + Number(m) * 60 + Number(sec) + Number(ms) / 1000;
};

// Free local alignment of an existing vo-*.mp3 with its known script text (used only when vo-data.json wasn't saved).
function alignVoWords(mp3File, scriptText) {
  const dur = probe(mp3File).duration || 3.0;
  const toks = String(scriptText || '').trim().split(/\s+/).filter(Boolean);
  if (!toks.length) return { file: mp3File, dur, text: '', words: [] };

  // Detect leading/trailing silence via whisper if available so start/end times match actual speech cleanly.
  let speechStart = 0.04;
  let speechEnd = Math.max(0.4, dur - 0.08);
  const tools = path.join(ROOT, 'tools');
  const model = safeWhisperModel(config.voice.whisperModel);
  const language = safeWhisperLanguage(config.voice.whisperLanguage);
  if (fs.existsSync(path.join(tools, model))) {
    try {
      const wav = path.join(tools, 'vo-align-in.wav');
      const srt = path.join(tools, 'vo-align-out.srt');
      fs.rmSync(srt, { force: true });
      run('ffmpeg', ['-y', '-v', 'error', '-i', mp3File, '-vn', '-ac', '1', '-ar', '16000', wav]);
      run('ffmpeg', ['-y', '-v', 'error', '-i', 'vo-align-in.wav', '-af', `whisper=model=${model}:language=${language}:format=srt:destination=vo-align-out.srt:use_gpu=false`, '-f', 'null', '-'], { cwd: tools });
      if (fs.existsSync(srt)) {
        const segs = fs.readFileSync(srt, 'utf8')
          .split(/\r?\n\r?\n/)
          .map((b) => {
            const m = b.match(/(\d+:\d+:\d+,\d+) --> (\d+:\d+:\d+,\d+)\r?\n([\s\S]+)/);
            return m ? { start: srtTime(m[1]), end: srtTime(m[2]), text: m[3].trim() } : null;
          })
          .filter(Boolean);
        if (segs.length) {
          speechStart = Math.max(0, segs[0].start);
          speechEnd = Math.min(dur, Math.max(speechStart + 0.4, segs.at(-1).end));
        }
      }
      fs.rmSync(wav, { force: true });
      fs.rmSync(srt, { force: true });
    } catch {
      // Fall back to proportional timing across mp3 duration.
    }
  }

  // Distribute timing across exact script words weighted by syllable/character length + punctuation pauses.
  const weights = toks.map((w) => {
    let wt = Math.max(2, w.replace(/[^a-zA-Z0-9]/g, '').length) + 1.2;
    if (/[.!?]$/.test(w)) wt += 3.2;
    else if (/[,;:]$/.test(w)) wt += 1.6;
    return wt;
  });
  const totalW = weights.reduce((a, b) => a + b, 0);
  const span = Math.max(0.4, speechEnd - speechStart);
  let cur = speechStart;
  const words = toks.map((text, i) => {
    const d = (weights[i] / totalW) * span;
    const end = cur + d * (/[.!?]$/.test(text) ? 0.78 : 0.96);
    const item = { text, start: Number(cur.toFixed(3)), end: Number(Math.min(dur, end).toFixed(3)) };
    cur += d;
    return item;
  });
  return { file: mp3File, dur, text: scriptText, words };
}

function loadOrBuildVoMap(dir, meta) {
  const voDataFile = path.join(dir, 'vo-data.json');
  const map = new Map();
  if (fs.existsSync(voDataFile)) {
    const saved = readJson(voDataFile, []);
    for (const item of saved) {
      if (!item?.file) continue;
      const full = path.isAbsolute(item.file) ? item.file : path.join(dir, path.basename(item.file));
      if (fs.existsSync(full)) {
        map.set(path.basename(full), { ...item, file: full });
      }
    }
    return map;
  }

  // Legacy v1 episode: pair vo-01.mp3, vo-02.mp3... with meta.script[] and cache vo-data.json for future rerenders.
  const voFiles = fs.readdirSync(dir).filter((f) => /^vo-\d+\.mp3$/i.test(f)).sort();
  const scripts = Array.isArray(meta.script) ? meta.script : [];
  const saved = [];
  voFiles.forEach((f, i) => {
    const full = path.join(dir, f);
    const aligned = alignVoWords(full, scripts[i] || '');
    map.set(f, aligned);
    saved.push({ file: f, dur: aligned.dur, text: aligned.text, words: aligned.words });
  });
  if (saved.length) writeJson(voDataFile, saved);
  return map;
}

function hydrateClip(pool, key) {
  const raw = pool[key];
  if (!raw) throw new Error(`Clip "${key}" not found in data/pool.json`);
  const clip = { ...raw, key, platformLabel: PLATFORM[key.split(':')[0]] || key.split(':')[0] };
  clip.transcript = loadClipTranscript(clip);
  return clip;
}

function defaultWindow(c, maxLen) {
  const a = c.analysis || {};
  let start = a.bestIn ?? 0;
  let end = c.isVideo ? (a.bestOut ?? c.duration) : config.edit.imageSeconds;
  if (end - start > maxLen) {
    start = Math.max(a.bestIn ?? 0, (a.peak ?? (start + end) / 2) - maxLen * 0.45);
    end = Math.min(a.bestOut ?? c.duration, start + maxLen);
  }
  return { start, end };
}

export async function rerenderEpisode({ dir, outName, useAi = false, fresh = false, reuseSegments = false, keepSegments = false } = {}) {
  const epDir = resolveEpisodeDir(dir);
  const meta = readJson(path.join(epDir, 'meta.json'));
  const pool = loadPool();
  const voMap = loadOrBuildVoMap(epDir, meta);
  const planFile = path.join(epDir, 'edit-plan.json');
  const existingPlan = !fresh && fs.existsSync(planFile) ? readJson(planFile) : null;

  let beats;
  if (existingPlan?.beats?.length) {
    beats = existingPlan.beats.map((pb) => {
      const clip = hydrateClip(pool, pb.clipKey);
      const vo = pb.voFile ? voMap.get(path.basename(pb.voFile)) || null : null;
      const firstCut = pb.cuts?.[0] || defaultWindow(clip, config.edit.maxClipSeconds);
      const lastCut = pb.cuts?.at(-1) || firstCut;
      return { clip, start: firstCut.start, end: lastCut.end, text: vo?.text || pb.voText || '', vo };
    });
  } else {
    // Reconstruct compilation beats from meta.clips + vo-*.mp3.
    const clips = (meta.clips || []).map((k) => hydrateClip(pool, k));
    if (!clips.length) throw new Error('meta.json has no clips[]');
    const voList = [...voMap.values()];
    if (meta.mode === 'story') {
      beats = clips.map((c, i) => ({ clip: c, ...defaultWindow(c, 45), vo: voList[i] || null, text: voList[i]?.text || '' }));
    } else {
      const [A, ...rest] = clips;
      const aDur = A.isVideo ? A.duration : config.edit.imageSeconds;
      const aIn = A.analysis?.bestIn ?? 0;
      const aOut = A.analysis?.bestOut ?? aDur;
      const loopCut = findCleanLoopCut(A, A.analysis?.peak ?? (aIn + aOut) / 2, aIn, aOut);
      const openEnd = Math.min(aOut, loopCut + config.edit.maxClipSeconds);
      const closeStart = Math.max(aIn, loopCut - 15);
      beats = [
        { clip: A, start: loopCut, end: openEnd, text: '', vo: null },
        ...rest.map((c, i) => ({
          clip: c,
          ...defaultWindow(c, config.edit.maxClipSeconds),
          text: voList[i]?.text || '',
          vo: voList[i] || null,
        })),
        { clip: A, start: closeStart, end: loopCut, text: '', vo: null },
      ];
    }
  }

  let plan;
  if (existingPlan && !useAi) {
    plan = validateAndEnrichPlan(existingPlan, {
      mode: meta.mode || 'compilation',
      beats,
      hookText: existingPlan.hookText || meta.hookText,
      subscribeTexts: config.render.defaultSubscribeTexts,
    });
  } else {
    plan = await directEpisode({
      mode: meta.mode || 'compilation',
      beats,
      hookText: existingPlan?.hookText || meta.hookText,
      subscribeTexts: config.render.defaultSubscribeTexts,
      useAi,
    });
  }

  writeJson(planFile, plan);
  const finalOutName = outName || 'short-v2.mp4';
  log(`rerendering ${path.basename(epDir)} -> ${finalOutName} (0 ElevenLabs credits spent)`);
  const res = renderEpisode({
    dir: epDir,
    beats,
    hookText: plan.hookText,
    subscribeTexts: plan.subscribePopups.map((p) => p.text),
    plan,
    outName: finalOutName,
    mode: meta.mode || 'compilation',
    reuseSegments,
    keepSegments,
  });
  log(`done: ${res.file} (${res.duration.toFixed(1)}s)`);
  return res;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      replace: { type: 'boolean', default: false },
      direct: { type: 'boolean', default: false },
      fresh: { type: 'boolean', default: false },
      'reuse-segments': { type: 'boolean', default: false },
      'keep-segments': { type: 'boolean', default: false },
    },
  });
  await rerenderEpisode({
    dir: positionals[0],
    outName: values.replace ? 'short.mp4' : (values.out || 'short-v2.mp4'),
    useAi: values.direct,
    fresh: values.fresh,
    reuseSegments: values['reuse-segments'],
    keepSegments: values['keep-segments'],
  });
}
