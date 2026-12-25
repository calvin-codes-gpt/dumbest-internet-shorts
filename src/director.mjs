// Edit Director: plans pacing, tightened micro-cuts, seamless loop seam, punch-in zooms,
// comedic freeze-beats, transitions, SFX, caption emphasis words, and subtitle suppression.
// Always validates & sanitizes output so a bad AI plan can never crash ffmpeg.
import fs from 'node:fs';
import path from 'node:path';
import { parseJson, write } from './ai.mjs';
import { config, log } from './lib.mjs';
import { getCachedClipMeta } from './framing.mjs';
import { SFX_TYPES } from './sfx.mjs';

export const TRANSITIONS = ['cut', 'whoosh', 'swoosh', 'flash', 'zoom_in', 'wipe', 'fade'];
const TRANSITION_DUR = { cut: 0, whoosh: 0.22, swoosh: 0.16, flash: 0.16, zoom_in: 0.22, wipe: 0.20, fade: 0.22 };

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(n) ? n : lo));

export function loadClipTranscript(clip) {
  if (Array.isArray(clip.transcript) && clip.transcript.length) return clip.transcript;
  if (!clip.file) return [];
  const f = path.join(path.dirname(clip.file), 'transcript.json');
  if (!fs.existsSync(f)) return [];
  try {
    const tr = JSON.parse(fs.readFileSync(f, 'utf8'));
    return Array.isArray(tr) ? tr : [];
  } catch {
    return [];
  }
}

// Snaps a desired loop cut time on Clip A to a clean Whisper sentence/word boundary so we never chop a word in half.
export function findCleanLoopCut(clip, targetTime, minStart, maxEnd) {
  const tr = loadClipTranscript(clip);
  if (!tr.length) return clamp(targetTime, minStart + 2.5, maxEnd - 3);
  const candidates = [];
  for (let i = 0; i < tr.length; i++) {
    const w = tr[i];
    if (w.start < minStart + 2.5 || w.start > maxEnd - 3) continue;
    const dist = Math.abs(w.start - targetTime);
    if (dist > 3.5) continue;
    const prev = tr[i - 1];
    const isSentenceEnd = prev && /[.!?]$/.test(prev.text.trim());
    const gap = prev ? Math.max(0, w.start - prev.end) : 0.4;
    const score = (isSentenceEnd ? 3 : 0) + Math.min(2, gap * 3) - dist * 0.85;
    candidates.push({ t: Math.max(minStart + 1, w.start - 0.04), score });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.t ?? clamp(targetTime, minStart + 2.5, maxEnd - 3);
}

// Detects whether a clip already has big baked-in captions or garbled Whisper audio where overlaying subs hurts readability.
export function shouldShowClipSubs(clip) {
  const a = clip.analysis || {};
  if (!a.hasSpeech || !clip.hasAudio || !clip.isVideo) return false;
  if (a.hasBakedCaptions === true) return false;

  const textBlob = [
    a.summary || '',
    a.speech || '',
    ...(a.aiTells || []),
    ...(a.whatHappens || []).map((e) => e.event || ''),
  ].join(' ');

  // Strong signals that the video already burns in its own big captions.
  const bakedHits = (textBlob.match(/caption\s*['":]|subtitle\s*['":]|on-screen text|stacked bold text|comic[- ]style caption|year caption|on-screen:/gi) || []).length;
  if (bakedHits >= 2) return false;

  // Strong signals that Whisper ASR is garbled or mostly laugh-track / screaming.
  if (/asr is garbled|transcript is (?:partly )?garbled|fragmentary clip audio|loud laugh track/i.test(textBlob)) return false;

  const tr = loadClipTranscript(clip);
  if (!tr.length) return false;
  return true;
}

// Picks 2-4 punchy emphasis words from a voiceover line for color pop styling.
const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'they', 'them', 'their', 'have', 'been', 'were', 'was',
  'are', 'you', 'your', 'just', 'into', 'onto', 'over', 'some', 'what', 'when', 'where', 'then', 'than', 'about',
  'here', 'there', 'also', 'only', 'next', 'more', 'most', 'very', 'still', 'like', 'already', 'these', 'those',
]);

export function pickEmphasisWords(text, maxWords = 3) {
  if (!text) return [];
  const words = text
    .replace(/[^a-zA-Z0-9$' -]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w.toLowerCase()));
  // Prefer numbers/prices, punchy nouns/adjectives, and words near the end (punchline!).
  const scored = words.map((w, idx) => ({
    w: w.toUpperCase(),
    score: (/\d|\$/.test(w) ? 4 : 0) + (w.length >= 6 ? 1.5 : 0) + (idx / Math.max(1, words.length)) * 2.5,
  }));
  scored.sort((a, b) => b.score - a.score);
  const out = [];
  for (const s of scored) {
    if (!out.includes(s.w)) out.push(s.w);
    if (out.length >= maxWords) break;
  }
  return out;
}

// Picks a clean 1-3 word accent span from hookText for highlight styling.
export function pickHookAccent(hookText) {
  if (!hookText) return '';
  const m = hookText.match(/(\$\d+[^\s]*\s+\w+|\$\d+[^\s]*|\d+%?\s+\w+)/i);
  if (m) return m[0].toUpperCase();
  const words = hookText.trim().split(/\s+/);
  return words.slice(-2).join(' ').toUpperCase();
}

// Builds a sensible heuristic plan when AI director isn't used or fails (and fills gaps in AI output).
function buildHeuristicBeat(b, idx, totalBeats, mode) {
  const c = b.clip;
  const a = c.analysis || {};
  const meta = getCachedClipMeta(c.file);
  const dur = c.isVideo ? meta.duration : config.edit.imageSeconds;
  const isFirst = idx === 0;
  const isLast = idx === totalBeats - 1 && mode === 'compilation';

  const start = clamp(b.start ?? a.bestIn ?? 0, 0, Math.max(0, dur - 0.6));
  const end = clamp(b.end ?? (c.isVideo ? a.bestOut : dur) ?? dur, start + 0.6, dur);
  const cutLen = end - start;

  // Choose clipMode: avoid dead static freezes when possible; use animated motion_hold when audioIsKey.
  const hasVo = Boolean(b.vo?.file || b.text?.trim());
  let clipMode = 'duck';
  if (hasVo && a.audioIsKey && c.hasAudio) {
    clipMode = 'motion_hold';
  }

  // Transitions: invisible hard cut on opening/loop; crisp varied whoosh/swoosh/flash between middle clips.
  let transitionIn = 'cut';
  if (idx > 0) {
    if (isLast) transitionIn = 'whoosh';
    else {
      const cycle = ['whoosh', 'swoosh', 'flash', 'zoom_in', 'swoosh'];
      transitionIn = cycle[(idx - 1) % cycle.length];
    }
  }

  // Auto punch-in zoom on the clip's peak or strongest reaction inside [start, end].
  const punchIns = [];
  const peakInCut = (a.peak >= start + 0.8 && a.peak <= end - 1.2) ? (a.peak - start) : null;
  const reactionsInCut = (a.reactions || [])
    .filter((r) => r.t >= start + 1.5 && r.t <= end - 1.5 && r.mood !== 'idle')
    .map((r) => r.t - start);

  if (isFirst && cutLen >= 4) {
    // Opening retention hook punch-in right near the start + second beat mid-clip.
    punchIns.push({ at: 0.15, dur: Math.min(2.2, cutLen * 0.25), scale: 1.12, x: 0.5, y: 0.45 });
    if (cutLen > 12) punchIns.push({ at: Number((cutLen * 0.52).toFixed(2)), dur: 2.4, scale: 1.16, x: 0.5, y: 0.48 });
  } else if (peakInCut !== null) {
    punchIns.push({ at: Number(peakInCut.toFixed(2)), dur: Math.min(2.4, Math.max(1.2, cutLen - peakInCut - 0.3)), scale: 1.16, x: 0.5, y: 0.46 });
  } else if (reactionsInCut.length) {
    const rt = reactionsInCut[0];
    punchIns.push({ at: Number(rt.toFixed(2)), dur: 2.0, scale: 1.15, x: 0.5, y: 0.46 });
  } else if (cutLen >= 8) {
    punchIns.push({ at: Number((cutLen * 0.45).toFixed(2)), dur: 2.0, scale: 1.13, x: 0.5, y: 0.48 });
  }

  // Add a subtle second punch-in on longer beats (>16s) for a visual pattern interrupt every ~6-8s.
  if (cutLen >= 16 && punchIns.length < 2) {
    const firstAt = punchIns[0]?.at ?? 3;
    const secondAt = firstAt < cutLen * 0.5 ? cutLen * 0.72 : cutLen * 0.25;
    if (Math.abs(secondAt - firstAt) >= 4.5 && secondAt + 2.2 < cutLen) {
      punchIns.push({ at: Number(secondAt.toFixed(2)), dur: 2.1, scale: 1.14, x: 0.5, y: 0.46 });
    }
  }
  punchIns.sort((x, y) => x.at - y.at);

  const sfx = [];
  if (isFirst) sfx.push({ at: 0.04, type: 'boom', gainDb: -8 });
  else if (transitionIn === 'flash') sfx.push({ at: 0.0, type: 'thud', gainDb: -10 });
  else if (transitionIn === 'zoom_in') sfx.push({ at: 0.0, type: 'swoosh', gainDb: -8 });
  else if (transitionIn !== 'cut') sfx.push({ at: 0.0, type: transitionIn === 'swoosh' ? 'swoosh' : 'whoosh', gainDb: -8 });

  // Subtle glitch SFX if clip is AI slop and not the opener.
  if (!isFirst && a.category === 'ai_slop' && a.aiTells?.length && cutLen >= 5) {
    sfx.push({ at: Number(Math.min(cutLen - 1.5, (punchIns[0]?.at ?? 3.5)).toFixed(2)), type: 'glitch', gainDb: -11 });
  }

  return {
    id: `beat-${String(idx).padStart(2, '0')}`,
    clipKey: c.key,
    role: isFirst ? 'hook_open' : isLast ? 'loop_setup' : 'body',
    cuts: [{ start: Number(start.toFixed(2)), end: Number(end.toFixed(2)), speed: 1.0 }],
    voFile: b.vo?.file ? path.basename(b.vo.file) : null,
    voText: b.vo?.text || b.text || '',
    clipMode,
    transitionIn,
    transitionDur: TRANSITION_DUR[transitionIn] || 0,
    baseZoom: { from: 1.0, to: c.isVideo ? 1.04 : 1.10 },
    punchIns,
    freezeBeats: [],
    emphasisWords: pickEmphasisWords(b.vo?.text || b.text || '', 3),
    showClipSubs: shouldShowClipSubs(c),
    sfx,
  };
}

// Strict validator & sanitizer: guarantees every field in an EDL is safe, within bounds, and ffmpeg-ready.
export function validateAndEnrichPlan(rawPlan, { mode, beats, hookText, subscribeTexts }) {
  const maxEpSec = config.edit.maxSeconds || 178;
  const maxClipSec = config.edit.maxClipSeconds || 32;
  const beatByKey = new Map();
  beats.forEach((b, idx) => {
    if (!beatByKey.has(b.clip.key)) beatByKey.set(b.clip.key, []);
    beatByKey.get(b.clip.key).push({ b, idx });
  });

  const baseBeats = beats.map((b, idx) => buildHeuristicBeat(b, idx, beats.length, mode));
  const rawBeats = Array.isArray(rawPlan?.beats) ? rawPlan.beats : [];

  const finalBeats = baseBeats.map((def, idx) => {
    const b = beats[idx];
    const c = b.clip;
    const meta = getCachedClipMeta(c.file);
    const dur = c.isVideo ? meta.duration : config.edit.imageSeconds;
    const rb = rawBeats[idx] && (!rawBeats[idx].clipKey || rawBeats[idx].clipKey === c.key) ? rawBeats[idx] : null;

    // Validate cuts.
    let cuts = def.cuts;
    if (rb && Array.isArray(rb.cuts) && rb.cuts.length && c.isVideo) {
      const valid = [];
      let sum = 0;
      for (const cut of rb.cuts.slice(0, 4)) {
        const speed = clamp(Number(cut.speed ?? 1.0), 0.88, 1.3);
        const s = clamp(Number(cut.start), 0, Math.max(0, dur - 0.6));
        const e = clamp(Number(cut.end), s + 0.6, dur);
        const outLen = (e - s) / speed;
        if (outLen < 0.6) continue;
        if (sum + outLen > maxClipSec + 4) {
          const allowed = Math.max(0.6, maxClipSec + 4 - sum);
          valid.push({ start: Number(s.toFixed(2)), end: Number(Math.min(dur, s + allowed * speed).toFixed(2)), speed: Number(speed.toFixed(2)) });
          sum += allowed;
          break;
        }
        valid.push({ start: Number(s.toFixed(2)), end: Number(e.toFixed(2)), speed: Number(speed.toFixed(2)) });
        sum += outLen;
      }
      if (valid.length && sum >= 1.5) cuts = valid;
    }

    const totalCutLen = cuts.reduce((acc, x) => acc + (x.end - x.start) / (x.speed || 1), 0);

    // Clip mode validation.
    const allowedModes = ['duck', 'motion_hold', 'mute_preview'];
    let clipMode = rb && allowedModes.includes(rb.clipMode) ? rb.clipMode : def.clipMode;
    if (!b.vo?.file && !b.text?.trim()) clipMode = 'duck';
    // If mute_preview was requested, ensure clip is long enough or fall back to motion_hold.
    if (clipMode === 'mute_preview' && (!c.isVideo || totalCutLen < (b.vo?.dur || 3) + 2)) {
      clipMode = c.analysis?.audioIsKey && c.hasAudio ? 'motion_hold' : 'duck';
    }

    // Transition validation (never xfade on beat 0 so loop seam is crisp).
    let transitionIn = rb && TRANSITIONS.includes(rb.transitionIn) ? rb.transitionIn : def.transitionIn;
    if (idx === 0) transitionIn = 'cut';
    const transitionDur = TRANSITION_DUR[transitionIn] || 0;

    // Base zoom validation.
    const bzFrom = clamp(Number(rb?.baseZoom?.from ?? def.baseZoom.from), 1.0, 1.12);
    const bzTo = clamp(Number(rb?.baseZoom?.to ?? def.baseZoom.to), 1.0, 1.14);

    // Punch-ins validation (non-overlapping, within cut length).
    const rawPunch = Array.isArray(rb?.punchIns) ? rb.punchIns : def.punchIns;
    const punchIns = [];
    for (const p of rawPunch.slice(0, 4)) {
      const at = clamp(Number(p.at), 0.05, Math.max(0.1, totalCutLen - 0.8));
      const pdur = clamp(Number(p.dur ?? 1.8), 0.5, Math.min(4.5, totalCutLen - at));
      if (pdur < 0.5) continue;
      if (punchIns.some((q) => at < q.at + q.dur + 0.35 && at + pdur + 0.35 > q.at)) continue;
      punchIns.push({
        at: Number(at.toFixed(2)),
        dur: Number(pdur.toFixed(2)),
        scale: Number(clamp(Number(p.scale ?? 1.16), 1.06, 1.32).toFixed(2)),
        x: Number(clamp(Number(p.x ?? 0.5), 0.2, 0.8).toFixed(2)),
        y: Number(clamp(Number(p.y ?? 0.48), 0.2, 0.8).toFixed(2)),
      });
    }

    // Freeze beats validation (max 1 per beat, short & punchy 0.45-0.8s).
    const rawFreeze = Array.isArray(rb?.freezeBeats) ? rb.freezeBeats : def.freezeBeats;
    const freezeBeats = [];
    for (const fz of rawFreeze.slice(0, 1)) {
      const at = clamp(Number(fz.at), 0.8, Math.max(0.9, totalCutLen - 0.4));
      if (at >= totalCutLen - 0.35) continue;
      freezeBeats.push({
        at: Number(at.toFixed(2)),
        dur: Number(clamp(Number(fz.dur ?? 0.55), 0.4, 0.8).toFixed(2)),
        label: String(fz.label || '').replace(/[{}\\\r\n]/g, ' ').trim().slice(0, 28).toUpperCase(),
        sfx: SFX_TYPES.includes(fz.sfx) ? fz.sfx : 'boom',
      });
    }

    // SFX validation.
    const rawSfx = Array.isArray(rb?.sfx) ? rb.sfx : def.sfx;
    const sfx = [];
    for (const sx of rawSfx.slice(0, 5)) {
      if (!SFX_TYPES.includes(sx.type)) continue;
      sfx.push({
        at: Number(clamp(Number(sx.at ?? 0), 0, Math.max(0, totalCutLen - 0.1)).toFixed(2)),
        type: sx.type,
        gainDb: Number(clamp(Number(sx.gainDb ?? -9), -22, -2).toFixed(1)),
      });
    }

    // Emphasis words.
    const rawEmph = Array.isArray(rb?.emphasisWords) && rb.emphasisWords.length ? rb.emphasisWords : def.emphasisWords;
    const emphasisWords = rawEmph
      .map((w) => String(w).replace(/[^a-zA-Z0-9$' -]/g, '').trim().toUpperCase())
      .filter((w) => w.length >= 2)
      .slice(0, 5);

    const showClipSubs = typeof rb?.showClipSubs === 'boolean'
      ? (rb.showClipSubs && Boolean(c.hasAudio && c.isVideo && loadClipTranscript(c).length))
      : def.showClipSubs;

    return {
      ...def,
      cuts,
      clipMode,
      transitionIn,
      transitionDur,
      baseZoom: { from: Number(bzFrom.toFixed(3)), to: Number(bzTo.toFixed(3)) },
      punchIns,
      freezeBeats,
      emphasisWords,
      showClipSubs,
      sfx,
    };
  });

  // Enforce seamless loop invariant in compilation mode: last beat ends cleanly right where beat 0 starts!
  if (mode === 'compilation' && finalBeats.length >= 3 && finalBeats[0].clipKey === finalBeats.at(-1).clipKey) {
    const firstStart = finalBeats[0].cuts[0].start;
    const lastBeat = finalBeats.at(-1);
    const lastCut = lastBeat.cuts.at(-1);
    if (lastCut && Math.abs(lastCut.end - firstStart) > 0.15 && firstStart > 2.5) {
      lastCut.end = Number(firstStart.toFixed(2));
      if (lastCut.start >= lastCut.end - 1.5) {
        lastCut.start = Number(Math.max(0, lastCut.end - 12).toFixed(2));
      }
    }
  }

  // Enforce global max duration cap (trim longest middle cut slightly if needed, never chop the opener or loop).
  const estBeatDur = (fb, idx) => {
    const cutSum = fb.cuts.reduce((s, x) => s + (x.end - x.start) / (x.speed || 1), 0);
    const fzSum = fb.freezeBeats.reduce((s, f) => s + f.dur, 0);
    const voDur = beats[idx]?.vo?.dur || 0;
    const lead = fb.clipMode === 'motion_hold' && voDur ? voDur + 0.18 : 0;
    const tail = fb.clipMode === 'duck' && voDur ? Math.max(0, voDur + 0.25 - cutSum) : 0;
    return lead + cutSum + fzSum + tail - (idx > 0 ? fb.transitionDur : 0);
  };

  let estTotal = finalBeats.reduce((s, fb, i) => s + estBeatDur(fb, i), 0);
  let guard = 0;
  while (estTotal > maxEpSec && guard++ < 15) {
    // Trim 2s off the longest middle beat cut (keeping >= 6s).
    let longestIdx = -1;
    let longestLen = 6.5;
    for (let i = 1; i < finalBeats.length - 1; i++) {
      const len = finalBeats[i].cuts.reduce((s, x) => s + (x.end - x.start), 0);
      if (len > longestLen) { longestLen = len; longestIdx = i; }
    }
    if (longestIdx < 0) break;
    const lc = finalBeats[longestIdx].cuts.at(-1);
    const trim = Math.min(estTotal - maxEpSec + 0.5, (lc.end - lc.start) - 2.5);
    if (trim <= 0.2) break;
    lc.end = Number((lc.end - trim).toFixed(2));
    estTotal = finalBeats.reduce((s, fb, i) => s + estBeatDur(fb, i), 0);
  }

  const finalHook = String(rawPlan?.hookText || hookText || '').replace(/[{}\\\r\n]/g, ' ').trim();
  const finalHookAccent = String(rawPlan?.hookAccent || pickHookAccent(finalHook)).replace(/[{}\\\r\n]/g, ' ').trim().toUpperCase();
  const rawSubs = Array.isArray(rawPlan?.subscribePopups) && rawPlan.subscribePopups.length
    ? rawPlan.subscribePopups
    : (subscribeTexts || config.render.defaultSubscribeTexts).slice(0, 2).map((txt, i) => ({
        atFrac: config.render.subscribeAt[i % config.render.subscribeAt.length],
        text: txt,
        sfx: 'pop',
      }));

  const subscribePopups = rawSubs.slice(0, 2).map((p, i) => ({
    atFrac: Number(clamp(Number(p.atFrac ?? config.render.subscribeAt[i % 2]), 0.18, 0.86).toFixed(3)),
    text: String(p.text || config.render.defaultSubscribeTexts[i % 2]).replace(/[{}\\\r\n]/g, ' ').trim().toUpperCase().slice(0, 34),
    sfx: SFX_TYPES.includes(p.sfx) ? p.sfx : 'pop',
  }));

  const musicBedCfg = config.render.musicBed || { enabled: true, gainDb: -28 };
  return {
    version: 2,
    mode,
    hookText: finalHook,
    hookAccent: finalHookAccent,
    hookSfx: SFX_TYPES.includes(rawPlan?.hookSfx) ? rawPlan.hookSfx : 'boom',
    musicBed: {
      enabled: rawPlan?.musicBed?.enabled ?? musicBedCfg.enabled ?? true,
      gainDb: Number(clamp(Number(rawPlan?.musicBed?.gainDb ?? musicBedCfg.gainDb ?? -28), -38, -18).toFixed(1)),
    },
    subscribePopups,
    beats: finalBeats,
  };
}

// Calls the AI Edit Director (preferring config.ai.directorProviders if set, falling back cleanly).
export async function directEpisode({ mode, beats, hookText, subscribeTexts, useAi = true }) {
  const context = { mode, beats, hookText, subscribeTexts };
  if (!useAi) {
    return validateAndEnrichPlan(null, context);
  }

  const brief = beats.map((b, i) => {
    const c = b.clip;
    const a = c.analysis || {};
    const meta = getCachedClipMeta(c.file);
    const tr = loadClipTranscript(c);
    const trPreview = tr.slice(0, 45).map((w) => `[${w.start.toFixed(1)}]${w.text}`).join(' ');
    return `## Beat ${i} (${i === 0 ? 'HOOK OPEN' : i === beats.length - 1 && mode === 'compilation' ? 'LOOP SETUP -> loops seamlessly into Beat 0' : 'BODY'})
clipKey: "${c.key}" | ${meta.width}x${meta.height} (ar ${meta.ar.toFixed(2)}) | dur: ${meta.duration.toFixed(2)}s | category: ${a.category} | audioIsKey: ${Boolean(a.audioIsKey)}
defaultWindow: ${b.start.toFixed(2)}s - ${b.end.toFixed(2)}s | peak: ${a.peak}s
VO (${b.vo?.dur ? `${b.vo.dur.toFixed(2)}s` : 'none'}): ${b.vo?.text || b.text || '(none)'}
Summary: ${a.summary}
Events: ${(a.whatHappens || []).map((e) => `[${e.t}s] ${e.event}`).join(' ')}
AI tells: ${(a.aiTells || []).slice(0, 3).join('; ') || 'none'}
Transcript sample: ${trPreview || '(none)'}`;
  }).join('\n\n');

  const system = `You are a sharp, retention-obsessed YouTube Shorts edit director for a deadpan "internet archaeologist" channel.
Your job is to return a JSON Edit Decision List (EDL) that makes this Short feel crisply edited, funny, fast-paced, and seamless to loop.

Rules:
- Keep total episode runtime under ${config.edit.maxSeconds - 4}s (target ~120-165s). Cut dead air, redundant intros, logo splashes, and corrupted/glitchy video sections!
- You may specify 1-3 micro-cuts per beat ("cuts": [{"start": s, "end": e, "speed": 1.0}]) to jump straight to the funniest/strongest moments in long clips (e.g. pick the 2 best fails or skip glitchy frames).
- LOOP SEAM (compilation mode): Beat 0 starts mid-clip A at a clean speech/beat boundary ("loopCut") and runs through the punchline; the final beat ends at the EXACT same timestamp "loopCut" so the video loops invisibly into Beat 0. Beat 0 transitionIn MUST be "cut".
- VOICEOVER & AUDIO: Never talk over a clip whose original audio IS the joke (audioIsKey: true). Use "clipMode": "motion_hold" (animated slow-zoom intro during VO before snapping into full clip audio) OR "mute_preview" (short muted visual lead-in before full audio). When audioIsKey is false, use "duck".
- VISUAL RETENTION: Add 1-2 tasteful punch-in zooms ("punchIns": [{"at": sec_into_beat_cuts, "dur": 1.6-2.8, "scale": 1.12-1.26, "x": 0.5, "y": 0.45}]) on punchlines/reactions. Add at most 1-2 short comedic "freezeBeats" across the ENTIRE video (dur 0.45-0.7s, short uppercase label <= 24 chars, sfx "boom" or "thud") ONLY on an iconic absurd moment.
- TRANSITIONS: Pick from ${JSON.stringify(TRANSITIONS)}. Vary between "whoosh", "swoosh", "flash", "zoom_in", "cut".
- SFX: Pick from ${JSON.stringify(SFX_TYPES)} with tasteful gainDb (-14 to -6). Sync transition whooshes at 0.0, glitch on AI slop reveals, boom/thud on punchlines.
- CAPTIONS: Set "showClipSubs": false whenever a clip ALREADY has baked-in captions on screen or garbled Whisper audio! Set "emphasisWords" (2-3 uppercase words from each beat's VO) to highlight in gold.
- Return ONLY valid JSON matching:
{
  "hookText": "max 7 words",
  "hookAccent": "1-3 uppercase words from hookText to highlight",
  "hookSfx": "boom",
  "subscribePopups": [{"atFrac": 0.34, "text": "short uppercase", "sfx": "pop"}, {"atFrac": 0.74, "text": "short uppercase", "sfx": "pop"}],
  "beats": [
    {
      "clipKey": "exact clipKey",
      "cuts": [{"start": 0, "end": 10, "speed": 1.0}],
      "clipMode": "duck" | "motion_hold" | "mute_preview",
      "transitionIn": "cut" | "whoosh" | "swoosh" | "flash" | "zoom_in" | "wipe" | "fade",
      "baseZoom": {"from": 1.0, "to": 1.04},
      "punchIns": [{"at": 2.0, "dur": 2.0, "scale": 1.16, "x": 0.5, "y": 0.45}],
      "freezeBeats": [{"at": 5.0, "dur": 0.55, "label": "SHORT TAG", "sfx": "boom"}],
      "emphasisWords": ["WORD1", "WORD2"],
      "showClipSubs": false,
      "sfx": [{"at": 0.0, "type": "whoosh", "gainDb": -8}]
    }
  ]
}`;

  const providers = config.ai.directorProviders?.length ? config.ai.directorProviders : config.ai.providers;
  try {
    log('  directing edit plan with AI...');
    const raw = parseJson(await write(system, brief, { providers, timeout: 300000 }));
    return validateAndEnrichPlan(raw, context);
  } catch (e) {
    log(`  edit director AI fallback (${e.message.split('\n')[0].slice(0, 120)}); using deterministic smart edit plan`);
    return validateAndEnrichPlan(null, context);
  }
}
