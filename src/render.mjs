// High-craft deterministic FFmpeg + ASS renderer for Dumbest Internet Shorts.
// Executes a validated edit-plan.json (from director.mjs) with smart framing, dynamic punch-ins,
// motion-hold intros, freeze-beats, xfade transitions, SFX bus, ducked ambient bed, and karaoke captions.
import fs from 'node:fs';
import path from 'node:path';
import { ASSETS, config, log, probe, run } from './lib.mjs';
import { analyzeCutFraming, getCachedClipMeta } from './framing.mjs';
import { getMusicBedFile, getSfxFile } from './sfx.mjs';
import { loadClipTranscript, validateAndEnrichPlan } from './director.mjs';

const R = config.render;
const L = R.layout;

const XFADE_MAP = {
  whoosh: 'smoothleft',
  swoosh: 'slideleft',
  wipe: 'wipeleft',
  flash: 'fadewhite',
  zoom_in: 'zoomin',
  fade: 'fadeblack',
};

// ---------- ASS helpers ----------

function assTime(t) {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

const cleanAss = (s) => String(s || '').replace(/[{}\\\r\n]/g, ' ').replace(/\s+/g, ' ').trim();

const normWord = (w) => String(w || '').replace(/[^a-zA-Z0-9$]/g, '').toUpperCase();

// Groups words into crisp 2-3 word lines (keeping line width tight for vertical Shorts).
function groupWords(words, maxWords, maxChars = 19) {
  const groups = [];
  let cur = [];
  let chars = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const prev = cur.at(-1);
    const gap = prev ? w.start - prev.end : 0;
    const len = w.text.length + (cur.length ? 1 : 0);
    if (cur.length && (cur.length >= maxWords || chars + len > maxChars || gap > 0.85)) {
      groups.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(w);
    chars += len;
    if (/[.!?]$/.test(w.text) && cur.length >= 2) {
      groups.push(cur);
      cur = [];
      chars = 0;
    }
  }
  if (cur.length) groups.push(cur);
  return groups;
}

// Active word-by-word karaoke pop captions for the host voiceover.
function voCaptionEvents(words, offset, style, emphasisWords = []) {
  if (!words?.length) return [];
  const emphSet = new Set(emphasisWords.map(normWord).filter(Boolean));
  const groups = groupWords(words, R.wordsPerCaption || 3, 18);
  const out = [];

  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const nextGroupStart = groups[gi + 1]?.[0]?.start ?? Infinity;
    const groupEnd = Math.min(nextGroupStart, g.at(-1).end + 0.32);

    for (let wi = 0; wi < g.length; wi++) {
      const wStart = g[wi].start;
      const wEnd = wi + 1 < g.length ? Math.max(wStart + 0.05, g[wi + 1].start) : Math.max(wStart + 0.08, groupEnd);
      const rendered = g.map((item, k) => {
        const txt = cleanAss(item.text).toUpperCase();
        const isEmph = emphSet.has(normWord(item.text));
        if (k === wi) {
          // Active word pops in bright Electric Gold (or Coral-Gold if emphasis word).
          const col = isEmph ? '&H003888FF&' : '&H0000D7FF&';
          return `{\\c${col}\\fscx108\\fscy108}${txt}{\\c&H00FFFFFF&\\fscx100\\fscy100}`;
        }
        if (isEmph) return `{\\c&H0090EEFF&}${txt}{\\c&H00FFFFFF&}`;
        return txt;
      }).join(' ');

      const pop = wi === 0 ? '{\\fscx90\\fscy90\\t(0,75,\\fscx100\\fscy100)}' : '';
      out.push(`Dialogue: 2,${assTime(offset + wStart)},${assTime(offset + wEnd)},${style},,0,0,0,,${pop}${rendered}`);
    }
  }
  return out;
}

// Clean, non-stuck clip speech subtitles (capped at max 3.0s per cue, splits across pauses).
function clipSubEvents(words, offset, perLine = 5) {
  if (!words?.length) return [];
  const groups = groupWords(words, perLine, 34);
  const out = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const start = g[0].start;
    const nextStart = groups[i + 1]?.[0]?.start ?? Infinity;
    // Cap duration tightly so Whisper silence gaps never freeze a subtitle on screen.
    const naturalEnd = Math.min(g.at(-1).end + 0.25, start + 3.0);
    const end = Math.min(nextStart, naturalEnd);
    if (end - start < 0.15) continue;
    const text = cleanAss(g.map((w) => w.text).join(' '));
    if (!text) continue;
    out.push(`Dialogue: 1,${assTime(offset + start)},${assTime(offset + end)},Sub,,0,0,0,,{\\fad(60,80)}${text}`);
  }
  return out;
}

function formatHookText(hookText, hookAccent) {
  const full = cleanAss(hookText).toUpperCase();
  if (!full) return '';
  const accent = cleanAss(hookAccent).toUpperCase();
  if (accent && full.includes(accent)) {
    const idx = full.indexOf(accent);
    return `${full.slice(0, idx)}{\\c&H0000D7FF&}${accent}{\\c&H00FFFFFF&}${full.slice(idx + accent.length)}`;
  }
  return full;
}

function progressBarEvents(totalDur) {
  if (R.progressBar?.enabled === false || totalDur <= 2) return [];
  const slices = 90;
  const dt = totalDur / slices;
  const h = R.progressBar?.height || 8;
  const out = [];
  // Subtle dark track behind progress bar.
  out.push(`Dialogue: 5,${assTime(0)},${assTime(totalDur)},ProgBg,,0,0,0,,{\\an7\\pos(0,0)\\p1}m 0 0 l 1080 0 1080 ${h} 0 ${h}{\\p0}`);
  for (let i = 0; i < slices; i++) {
    const t0 = i * dt;
    const t1 = Math.min(totalDur, (i + 1) * dt);
    const w = Math.max(8, Math.round(((i + 1) / slices) * 1080));
    out.push(`Dialogue: 6,${assTime(t0)},${assTime(t1)},ProgFg,,0,0,0,,{\\an7\\pos(0,0)\\p1}m 0 0 l ${w} 0 ${w} ${h} 0 ${h}{\\p0}`);
  }
  return out;
}

function writeAss(file, events) {
  const capMargin = L.captionMarginV ?? 470;
  const cardCapMargin = L.cardCaptionMarginV ?? 410;
  const hookMargin = L.hookMarginV ?? 220;
  const creditMargin = L.creditMarginV ?? 68;
  const popupMargin = L.popupMarginV ?? 340;
  const subFont = R.subFont || 'Segoe UI';

  fs.writeFileSync(file, `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,${R.font},84,&H00FFFFFF,&H00FFFFFF,&H00000000,&H90000000,1,0,0,0,100,100,0,0,1,8,4,2,65,65,${capMargin},1
Style: CapCard,${R.font},82,&H00FFFFFF,&H00FFFFFF,&H00000000,&H90000000,1,0,0,0,100,100,0,0,1,8,4,2,65,65,${cardCapMargin},1
Style: Sub,${subFont},48,&H00F8F8F8,&H00F8F8F8,&H00000000,&HA8000000,1,0,0,0,100,100,0,0,3,10,0,2,80,80,290,1
Style: Hook,${R.font},72,&H00FFFFFF,&H00FFFFFF,&H00000000,&HC8000000,1,0,0,0,100,100,1,0,3,18,0,8,65,65,${hookMargin},1
Style: Credit,${subFont},26,&H28FFFFFF,&H28FFFFFF,&H00000000,&HB0000000,1,0,0,0,100,100,0.5,0,3,8,0,8,60,60,${creditMargin},1
Style: Popup,${R.font},52,&H00FFFFFF,&H00FFFFFF,&H001E1EE0,&H001E1EE0,1,0,0,0,100,100,1,0,3,16,0,8,70,70,${popupMargin},1
Style: Callout,${R.font},64,&H0000E5FF,&H0000E5FF,&H00000000,&HD0101018,1,0,0,0,100,100,1,0,3,16,0,5,70,70,0,1
Style: ProgBg,Arial,10,&H88000000,&H88000000,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
Style: ProgFg,Arial,10,&H0000D7FF,&H0000D7FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`);
}

// ---------- facecam (preserved for future use when enabled) ----------

function reactionFiles(mood) {
  const dir = path.join(ASSETS, 'reactions', mood);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /\.(mp4|mov|webm|mkv)$/i.test(f)).map((f) => path.join(dir, f));
}

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

function facecamPieces(events, total) {
  const idle = reactionFiles('idle');
  if (!idle.length) return null;
  const pieces = [];
  let cursor = 0;
  const pushIdle = (dur) => {
    while (dur > 0.05) {
      const d = Math.min(dur, R.facecam.maxIdlePiece);
      pieces.push({ file: pick(idle), dur: d });
      dur -= d;
    }
  };
  for (const ev of events.sort((a, b) => a.at - b.at)) {
    const files = reactionFiles(ev.mood);
    if (!files.length || ev.at < cursor) continue;
    pushIdle(ev.at - cursor);
    const dur = Math.min(ev.dur, total - ev.at);
    if (dur <= 0.2) break;
    pieces.push({ file: pick(files), dur });
    cursor = ev.at + dur;
  }
  pushIdle(total - cursor);
  return pieces;
}

function renderFacecam(pieces, out) {
  const S = R.facecam.size;
  const args = ['-y', '-v', 'error'];
  pieces.forEach((p) => args.push('-stream_loop', '-1', '-t', p.dur.toFixed(3), '-i', p.file));
  const chains = pieces.map((_, i) => `[${i}:v]crop='min(iw,ih)':'min(iw,ih)',scale=${S}:${S},fps=30,setsar=1,format=yuv420p,trim=duration=${pieces[i].dur.toFixed(3)},setpts=PTS-STARTPTS[f${i}]`);
  const filter = `${chains.join(';')};${pieces.map((_, i) => `[f${i}]`).join('')}concat=n=${pieces.length}:v=1:a=0[v]`;
  run('ffmpeg', [...args, '-filter_complex', filter, '-map', '[v]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', out]);
}

function circleMask(size, file) {
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=black:s=${size}x${size}`, '-vf', `format=gray,geq=lum='if(lte(hypot(X-W/2,Y-H/2),W/2-1),255,0)'`, '-frames:v', '1', file]);
  return file;
}

// ---------- dynamic motion & framing filters ----------

const escExpr = (e) => e.replace(/,/g, '\\,');

// Builds smooth time-based zoom + focal point expression for scale(eval=frame) + crop(1080:1920).
function buildMotionFilter(dur, baseZoom, punchIns = []) {
  const d = Math.max(0.5, dur).toFixed(3);
  const from = (baseZoom?.from ?? 1.0).toFixed(3);
  const to = (baseZoom?.to ?? 1.04).toFixed(3);
  const base = `(${from}+(${(Number(to) - Number(from)).toFixed(4)})*min(1,t/${d}))`;

  let zTerms = [base];
  let fxNum = ['0.5*0.01'];
  let fyNum = ['0.5*0.01'];
  let fDen = ['0.01'];

  for (const p of punchIns) {
    const a = p.at.toFixed(3);
    const b = (p.at + p.dur).toFixed(3);
    const delta = Math.max(0, p.scale - 1.0).toFixed(3);
    // Crisp 0.14s ramp-in, hold, 0.22s ease-out.
    const env = `between(t,${a},${b})*min(1,(t-${a})/0.14)*min(1,(${b}-t)/0.22)`;
    zTerms.push(`(${delta}*${env})`);
    fxNum.push(`(${p.x.toFixed(3)}*${env})`);
    fyNum.push(`(${p.y.toFixed(3)}*${env})`);
    fDen.push(`(${env})`);
  }

  const zRaw = `max(1.0,min(1.42,${zTerms.join('+')}))`;
  const hasDynamic = Math.abs(Number(to) - Number(from)) > 0.002 || Number(from) > 1.002 || punchIns.length > 0;
  if (!hasDynamic) return 'setsar=1';

  const z = escExpr(zRaw);
  const fx = punchIns.length ? escExpr(`(${fxNum.join('+')})/(${fDen.join('+')})`) : '0.5';
  const fy = punchIns.length ? escExpr(`(${fyNum.join('+')})/(${fDen.join('+')})`) : '0.5';

  return `scale=w='trunc(1080*(${z})/2)*2':h='trunc(1920*(${z})/2)*2':eval=frame:flags=fast_bilinear,` +
    `crop=1080:1920:x='max(0\\,min(iw-1080\\,(iw-1080)*(${fx})))':y='max(0\\,min(ih-1920\\,(ih-1920)*(${fy})))',setsar=1`;
}

// Builds smart framing filtergraph turning [0:v] into clean 1080x1920 [framed].
function buildFramingChain(framing, inLabel, outLabel) {
  const { crop, mode, lowRes, width, height } = framing;
  const needCrop = crop.w !== width || crop.h !== height || crop.x !== 0 || crop.y !== 0;
  const cropStr = needCrop ? `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},` : '';
  const denoise = lowRes ? 'hqdn3d=1.2:1.2:3:3,' : '';
  const sharpen = lowRes ? ',unsharp=3:3:0.32:3:3:0.0' : '';

  if (mode === 'full_bleed') {
    return `${inLabel}${cropStr}${denoise}scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920${sharpen},setsar=1,format=yuv420p${outLabel}`;
  }

  // Framed card for true landscape / 4:3: big crisp foreground positioned slightly upper-middle
  // so captions sit cleanly below without overlapping the video, over rich dark blurred BG.
  const cardW = L.media?.w || 1032;
  const cardH = L.media?.h || 1100;
  const cardTop = L.media?.top || 240;
  return `${inLabel}${cropStr}split[fbg0][ffg0];` +
    `[fbg0]scale=1080:1920:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=1080:1920,boxblur=30:2,eq=brightness=-0.28:saturation=1.25:contrast=1.05,vignette=PI/5:eval=init[fbg];` +
    `[ffg0]${denoise}scale=${cardW}:${cardH}:force_original_aspect_ratio=decrease:flags=lanczos${sharpen},pad=iw+8:ih+8:4:4:color=0x1e2028,setsar=1[ffg];` +
    `[fbg][ffg]overlay=(W-w)/2:${cardTop}+(${cardH}-h)/2,setsar=1,format=yuv420p${outLabel}`;
}

// ---------- per-beat rendering ----------

function renderSingleCut(clip, cut, framing, outFile) {
  const speed = cut.speed || 1.0;
  const rawLen = Math.max(0.5, cut.end - cut.start);
  const outLen = rawLen / speed;

  const args = ['-y', '-v', 'error'];
  if (clip.isVideo) args.push('-ss', cut.start.toFixed(3), '-t', rawLen.toFixed(3), '-i', clip.file);
  else args.push('-loop', '1', '-framerate', '30', '-t', outLen.toFixed(3), '-i', clip.file);

  const hasAudio = clip.isVideo && clip.hasAudio;
  if (!hasAudio) args.push('-f', 'lavfi', '-t', outLen.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo');

  const speedV = Math.abs(speed - 1.0) > 0.01 ? `setpts=(PTS-STARTPTS)/${speed.toFixed(4)},` : 'setpts=PTS-STARTPTS,';
  const framingChain = buildFramingChain(framing, '[v0]', '[v]');
  const vChain = `[0:v]${speedV}fps=30,setsar=1[v0];${framingChain}`;

  let aChain;
  if (hasAudio) {
    const tempo = Math.abs(speed - 1.0) > 0.01 ? `,atempo=${speed.toFixed(4)}` : '';
    const targetI = clip.analysis?.audioIsKey ? -14.5 : -16;
    aChain = `[0:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS${tempo},loudnorm=I=${targetI}:TP=-2:LRA=11,apad[a]`;
  } else {
    aChain = `[1:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[a]`;
  }

  run('ffmpeg', [
    ...args, '-filter_complex', `${vChain};${aChain}`,
    '-map', '[v]', '-map', '[a]', '-t', outLen.toFixed(3),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', outFile,
  ]);
  return outLen;
}

// Renders a full beat: micro-cuts -> motion/punch-ins -> freeze-beats -> motion-hold/VO mix.
function renderBeatSegment(beat, planBeat, segDir, idx) {
  const c = beat.clip;
  const meta = getCachedClipMeta(c.file);
  const workPrefix = path.join(segDir, `b${String(idx).padStart(2, '0')}`);

  // 1. Render each micro-cut with per-cut smart framing (crucial for mixed-aspect compilations!).
  const cutFiles = [];
  const cutMap = []; // Maps source cut ranges -> local beat-cut timeline
  let localT = 0;
  let dominantMode = 'full_bleed';
  let cardCount = 0;

  for (let ci = 0; ci < planBeat.cuts.length; ci++) {
    const cut = planBeat.cuts[ci];
    const framing = analyzeCutFraming(c.file, meta, cut.start, cut.end);
    if (framing.mode === 'framed_card') cardCount++;
    const f = `${workPrefix}-c${ci}.mp4`;
    const dur = renderSingleCut(c, cut, framing, f);
    cutFiles.push(f);
    cutMap.push({ srcStart: cut.start, srcEnd: cut.end, speed: cut.speed || 1.0, localStart: localT, localDur: dur });
    localT += dur;
  }
  dominantMode = cardCount > planBeat.cuts.length / 2 ? 'framed_card' : 'full_bleed';

  // 2. Concatenate micro-cuts if > 1 (with 15ms micro-fade at splice so jump cuts never click).
  let mergedCutsFile = cutFiles[0];
  const microCutPoints = [];
  if (cutFiles.length > 1) {
    mergedCutsFile = `${workPrefix}-merged.mp4`;
    const args = ['-y', '-v', 'error'];
    cutFiles.forEach((f) => args.push('-i', f));
    let fc = '';
    let acc = 0;
    for (let i = 0; i < cutFiles.length; i++) {
      const d = cutMap[i].localDur;
      if (i > 0) microCutPoints.push(acc);
      acc += d;
      const fin = i > 0 ? ',afade=t=in:st=0:d=0.015' : '';
      const fout = i < cutFiles.length - 1 ? `,afade=t=out:st=${Math.max(0, d - 0.015).toFixed(3)}:d=0.015` : '';
      fc += `[${i}:v]fps=30,setsar=1,setpts=PTS-STARTPTS[cv${i}];[${i}:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS${fin}${fout}[ca${i}];`;
    }
    fc += `${cutFiles.map((_, i) => `[cv${i}][ca${i}]`).join('')}concat=n=${cutFiles.length}:v=1:a=1[v][a]`;
    run('ffmpeg', [
      ...args, '-filter_complex', fc, '-map', '[v]', '-map', '[a]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', mergedCutsFile,
    ]);
  }

  // 3. Apply dynamic motion (base zoom + punch-ins), freeze-beats, and VO mixing in one clean pass.
  const outFile = `${workPrefix}-final.mp4`;
  const vo = beat.vo;
  const voDur = vo?.dur || 0;
  const clipMode = vo ? planBeat.clipMode : 'duck';
  const leadHold = vo && clipMode === 'motion_hold' ? voDur + 0.18 : 0;
  const fz = planBeat.freezeBeats?.[0] || null;
  const fzDur = fz ? fz.dur : 0;
  const bodyLen = localT + fzDur;
  const tail = vo && clipMode !== 'motion_hold' ? Math.max(0, voDur + 0.25 - bodyLen) : 0;
  const totalDur = leadHold + bodyLen + tail;

  const args = ['-y', '-v', 'error', '-i', mergedCutsFile];
  const voIdx = vo ? 1 : -1;
  if (vo) args.push('-i', vo.file);

  const motionFilter = buildMotionFilter(localT, planBeat.baseZoom, planBeat.punchIns || []);
  let fc = `[0:v]fps=30,setpts=PTS-STARTPTS,${motionFilter},format=yuv420p[vm0];`;

  // Optional freeze-beat insertion inside [vm0] / [0:a].
  let vAfterFreeze = '[vm0]';
  let aAfterFreeze = '[0:a]';
  if (fz && fz.at > 0.3 && fz.at < localT - 0.25) {
    const at = fz.at.toFixed(3);
    const fd = fz.dur.toFixed(3);
    const fzZoom = escExpr(`1.04+0.07*min(1,t/${fd})`);
    fc += `[vm0]split=3[vp1][vpf][vp2];` +
      `[vp1]trim=0:${at},setpts=PTS-STARTPTS[pre_v];` +
      `[vpf]trim=${at}:${(fz.at + 0.04).toFixed(3)},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${fd},trim=0:${fd},setpts=PTS-STARTPTS,` +
      `scale=w='trunc(1080*(${fzZoom})/2)*2':h='trunc(1920*(${fzZoom})/2)*2':eval=frame:flags=fast_bilinear,crop=1080:1920:(iw-1080)/2:(ih-1920)/2,` +
      `eq=contrast=1.08:saturation=1.14,setsar=1,format=yuv420p[fz_v];` +
      `[vp2]trim=${at},setpts=PTS-STARTPTS[post_v];` +
      `[pre_v][fz_v][post_v]concat=n=3:v=1:a=0[vfz];` +
      `[0:a]asplit=2[ap1][ap2];` +
      `[ap1]atrim=0:${at},asetpts=PTS-STARTPTS[pre_a];` +
      `anullsrc=r=48000:cl=stereo:d=${fd}[fz_a];` +
      `[ap2]atrim=${at},asetpts=PTS-STARTPTS[post_a];` +
      `[pre_a][fz_a][post_a]concat=n=3:v=0:a=1[afz];`;
    vAfterFreeze = '[vfz]';
    aAfterFreeze = '[afz]';
  }

  // Optional animated motion-hold lead-in (replaces dead static freeze frame for audioIsKey clips!).
  let vOut = vAfterFreeze;
  if (leadHold > 0.05) {
    const lh = leadHold.toFixed(3);
    const holdZoom = escExpr(`1.00+0.08*min(1,t/${lh})`);
    fc += `${vAfterFreeze}split=2[vh0][vmain];` +
      `[vh0]trim=0:0.04,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${lh},trim=0:${lh},setpts=PTS-STARTPTS,` +
      `scale=w='trunc(1080*(${holdZoom})/2)*2':h='trunc(1920*(${holdZoom})/2)*2':eval=frame:flags=fast_bilinear,crop=1080:1920:(iw-1080)/2:(ih-1920)/2,` +
      `eq=brightness=-0.10:contrast=1.04:saturation=0.92,vignette=PI/4.5:eval=init,setsar=1,format=yuv420p[vhold];` +
      `[vhold][vmain]concat=n=2:v=1:a=0[vwithhold];`;
    vOut = '[vwithhold]';
  }
  if (tail > 0.03) {
    fc += `${vOut}tpad=stop_mode=clone:stop_duration=${tail.toFixed(3)},setsar=1,format=yuv420p[vfinal];`;
    vOut = '[vfinal]';
  } else {
    fc += `${vOut}setsar=1,format=yuv420p[vfinal];`;
    vOut = '[vfinal]';
  }

  // Audio mixing: smooth ducking ramp + normalized VO.
  let origAudioChain = `${aAfterFreeze}aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS`;
  if (leadHold > 0.05) {
    origAudioChain += `,adelay=${Math.round(leadHold * 1000)}:all=1`;
  } else if (vo && clipMode === 'mute_preview') {
    const ve = (voDur + 0.12).toFixed(3);
    const duckExpr = escExpr(`if(lt(t,${ve}),0.06,if(lt(t,${(voDur + 0.34).toFixed(3)}),0.06+0.94*(t-${ve})/0.22,1))`);
    origAudioChain += `,volume='${duckExpr}':eval=frame`;
  } else if (vo && clipMode === 'duck') {
    const dv = (R.duckVolume ?? 0.15).toFixed(3);
    const ve = (voDur + 0.12).toFixed(3);
    const duckExpr = escExpr(`if(lt(t,${ve}),${dv},if(lt(t,${(voDur + 0.40).toFixed(3)}),${dv}+(1-${dv})*(t-${ve})/0.28,1))`);
    origAudioChain += `,volume='${duckExpr}':eval=frame`;
  }
  fc += `${origAudioChain},apad[orig_a];`;

  if (vo) {
    fc += `[${voIdx}:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,loudnorm=I=-13.5:TP=-1.5:LRA=7,apad[vo_a];` +
      `[orig_a][vo_a]amix=inputs=2:normalize=0:dropout_transition=0[afinal]`;
  } else {
    fc += `[orig_a]anull[afinal]`;
  }

  run('ffmpeg', [
    ...args, '-filter_complex', fc,
    '-map', '[vfinal]', '-map', '[afinal]', '-t', totalDur.toFixed(3),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', outFile,
  ]);

  // Measure actual rendered duration from ffprobe so xfade offsets are frame-exact!
  const actualDur = probe(outFile).duration || totalDur;

  return {
    file: outFile,
    duration: actualDur,
    leadHold,
    cutMap,
    freezeBeat: fz,
    microCutPoints,
    dominantMode,
  };
}

// ---------- episode render ----------

export function renderEpisode({ dir, beats, hookText, subscribeTexts, plan: providedPlan, outName = 'short.mp4', mode = 'compilation', reuseSegments = false, keepSegments = false }) {
  const plan = providedPlan || validateAndEnrichPlan(null, { mode, beats, hookText, subscribeTexts });
  const segDir = path.join(dir, 'segments');
  if (!reuseSegments) fs.rmSync(segDir, { recursive: true, force: true });
  fs.mkdirSync(segDir, { recursive: true });

  const segInfos = [];
  const assEvents = [];
  const faceEvents = [];
  const sfxQueue = []; // { at: globalSeconds, type, gainDb }
  const voWindows = []; // Track when VO is active so subscribe popups don't collide.

  // 1. Render every beat segment (or reuse existing rendered bNN-final.mp4 when iterating fast on captions/SFX/transitions).
  for (let i = 0; i < beats.length; i++) {
    const b = beats[i];
    const pb = plan.beats[i];
    const cachedFinal = path.join(segDir, `b${String(i).padStart(2, '0')}-final.mp4`);
    if (reuseSegments && fs.existsSync(cachedFinal)) {
      log(`  segment ${i + 1}/${beats.length} (reusing cached ${path.basename(cachedFinal)})`);
      const actualDur = probe(cachedFinal).duration || 5;
      const meta = getCachedClipMeta(b.clip.file);
      const cutMap = [];
      let localT = 0;
      const microCutPoints = [];
      let cardCount = 0;
      pb.cuts.forEach((cut, ci) => {
        const framing = analyzeCutFraming(b.clip.file, meta, cut.start, cut.end);
        if (framing.mode === 'framed_card') cardCount++;
        const speed = cut.speed || 1.0;
        const dur = Math.max(0.5, cut.end - cut.start) / speed;
        if (ci > 0) microCutPoints.push(localT);
        cutMap.push({ srcStart: cut.start, srcEnd: cut.end, speed, localStart: localT, localDur: dur });
        localT += dur;
      });
      const leadHold = b.vo && pb.clipMode === 'motion_hold' ? (b.vo.dur || 0) + 0.18 : 0;
      segInfos.push({
        beat: b,
        planBeat: pb,
        file: cachedFinal,
        duration: actualDur,
        leadHold,
        cutMap,
        freezeBeat: pb.freezeBeats?.[0] || null,
        microCutPoints,
        dominantMode: cardCount > pb.cuts.length / 2 ? 'framed_card' : 'full_bleed',
      });
    } else {
      log(`  segment ${i + 1}/${beats.length} (${pb.clipKey.split(':')[0]}, ${pb.cuts.length} cut${pb.cuts.length > 1 ? 's' : ''}, ${pb.clipMode}, trans=${pb.transitionIn})`);
      const info = renderBeatSegment(b, pb, segDir, i);
      segInfos.push({ beat: b, planBeat: pb, ...info });
    }
  }

  // 2. Compute exact global timeline positions accounting for xfade overlap durations.
  let cumDur = 0;
  for (let i = 0; i < segInfos.length; i++) {
    const seg = segInfos[i];
    const pb = seg.planBeat;
    const prevDur = i > 0 ? segInfos[i - 1].duration : 0;
    const wantTrans = i > 0 && pb.transitionIn !== 'cut' && XFADE_MAP[pb.transitionIn];
    const maxSafeTd = Math.min(prevDur * 0.35, seg.duration * 0.35, 0.28);
    const td = wantTrans ? Math.max(0, Math.min(pb.transitionDur || 0.2, maxSafeTd)) : 0;

    seg.actualTransition = td >= 0.08 ? XFADE_MAP[pb.transitionIn] : null;
    seg.actualTd = td >= 0.08 ? Number(td.toFixed(3)) : 0;
    seg.globalStart = i === 0 ? 0 : Math.max(0, cumDur - seg.actualTd);
    cumDur = seg.globalStart + seg.duration;

    const t = seg.globalStart;
    const b = seg.beat;
    const c = b.clip;
    const a = c.analysis || {};
    const clipActionStart = t + seg.leadHold;

    // Source credit pill.
    const creditEnd = Math.max(t + 0.5, t + seg.duration - (i < segInfos.length - 1 ? 0.1 : 0));
    assEvents.push(`Dialogue: 3,${assTime(t)},${assTime(creditEnd)},Credit,,0,0,0,,{\\fad(120,120)}${cleanAss(`${c.uploader}  ·  ${c.platformLabel}`)}`);

    // Voiceover word-by-word karaoke captions.
    if (b.vo?.words?.length) {
      const capStyle = seg.dominantMode === 'framed_card' ? 'CapCard' : 'Cap';
      assEvents.push(...voCaptionEvents(b.vo.words, t, capStyle, pb.emphasisWords));
      faceEvents.push({ at: t, dur: b.vo.dur, mood: 'talk' });
      voWindows.push({ start: t, end: t + b.vo.dur + 0.3 });
    }

    // Snap SFX when motion-hold releases into clip action.
    if (seg.leadHold > 0.2) {
      sfxQueue.push({ at: Math.max(0, clipActionStart - 0.08), type: 'swoosh', gainDb: -10 });
    }

    // Subtle swoosh on internal micro-cuts.
    for (const mcp of seg.microCutPoints) {
      const fzShift = seg.freezeBeat && mcp > seg.freezeBeat.at ? seg.freezeBeat.dur : 0;
      sfxQueue.push({ at: Math.max(0, clipActionStart + mcp + fzShift - 0.08), type: 'swoosh', gainDb: -12 });
    }

    // Freeze-beat callout badge + impact SFX.
    if (seg.freezeBeat) {
      const fzAt = clipActionStart + seg.freezeBeat.at;
      const fzDur = seg.freezeBeat.dur;
      sfxQueue.push({ at: Math.max(0, fzAt - 0.03), type: seg.freezeBeat.sfx || 'boom', gainDb: -8 });
      if (seg.freezeBeat.label) {
        assEvents.push(
          `Dialogue: 4,${assTime(fzAt)},${assTime(fzAt + fzDur + 0.12)},Callout,,0,0,0,,` +
          `{\\frz-3\\fscx72\\fscy72\\t(0,90,\\fscx106\\fscy106)\\t(90,150,\\fscx100\\fscy100)\\fad(0,120)}${cleanAss(seg.freezeBeat.label)}`
        );
      }
    }

    // Plan SFX cues for this beat.
    for (const sx of pb.sfx || []) {
      const baseT = sx.at <= 0.05 ? t : clipActionStart + sx.at;
      sfxQueue.push({ at: Math.max(0, baseT), type: sx.type, gainDb: sx.gainDb ?? -9 });
    }

    // Filtered clip speech subtitles (ONLY when enabled by director/heuristics!).
    if (pb.showClipSubs) {
      const tr = loadClipTranscript(c);
      if (tr.length) {
        const voBlockEnd = b.vo && pb.clipMode !== 'motion_hold' ? t + b.vo.dur + 0.25 : -1;
        const mappedWords = [];
        for (const cm of seg.cutMap) {
          for (const w of tr) {
            if (w.end <= cm.srcStart || w.start >= cm.srcEnd) continue;
            const relS = Math.max(0, (w.start - cm.srcStart) / cm.speed);
            const relE = Math.min(cm.localDur, (w.end - cm.srcStart) / cm.speed);
            if (relE <= relS) continue;
            let localS = cm.localStart + relS;
            let localE = cm.localStart + relE;
            if (seg.freezeBeat && localS >= seg.freezeBeat.at) {
              localS += seg.freezeBeat.dur;
              localE += seg.freezeBeat.dur;
            }
            if (clipActionStart + localS > voBlockEnd) {
              mappedWords.push({ text: w.text, start: localS, end: localE });
            }
          }
        }
        assEvents.push(...clipSubEvents(mappedWords, clipActionStart, R.wordsPerSub || 5));
      }
    }

    // Facecam reaction events mapped through micro-cuts.
    for (const r of a.reactions || []) {
      if (r.mood === 'idle') continue;
      for (const cm of seg.cutMap) {
        if (r.t >= cm.srcStart && r.t < cm.srcEnd) {
          let localAt = cm.localStart + (r.t - cm.srcStart) / cm.speed;
          if (seg.freezeBeat && localAt >= seg.freezeBeat.at) localAt += seg.freezeBeat.dur;
          faceEvents.push({ at: clipActionStart + localAt, dur: R.facecam.reactionSeconds, mood: r.mood });
          break;
        }
      }
    }
  }

  const totalDur = cumDur;

  // Hook title banner (0.0s -> hookSeconds).
  if (plan.hookText) {
    const hookDur = R.hookSeconds || 2.3;
    assEvents.push(
      `Dialogue: 4,${assTime(0.03)},${assTime(hookDur)},Hook,,0,0,0,,` +
      `{\\fad(0,220)\\fscx76\\fscy76\\t(0,110,\\fscx105\\fscy105)\\t(110,190,\\fscx100\\fscy100)}${formatHookText(plan.hookText, plan.hookAccent)}`
    );
  }

  // Subscribe engagement pop-ups (positioned in upper-safe lane, nudged out of VO collision if close).
  for (const pop of plan.subscribePopups || []) {
    let at = totalDur * pop.atFrac;
    const hitVo = voWindows.find((w) => at >= w.start - 0.4 && at <= w.end);
    if (hitVo && hitVo.end + 2.4 < totalDur - 2) at = hitVo.end + 0.35;
    assEvents.push(
      `Dialogue: 4,${assTime(at)},${assTime(at + 2.2)},Popup,,0,0,0,,` +
      `{\\fad(90,180)\\fscx65\\fscy65\\t(0,130,\\fscx106\\fscy106)\\t(130,220,\\fscx100\\fscy100)}${cleanAss(pop.text).toUpperCase()}`
    );
    sfxQueue.push({ at: Math.max(0, at), type: pop.sfx || 'pop', gainDb: -10 });
  }

  // Subtle top progress bar.
  assEvents.push(...progressBarEvents(totalDur));

  const assName = outName === 'short.mp4' ? 'captions.ass' : `${path.parse(outName).name}.ass`;
  writeAss(path.join(dir, assName), assEvents);

  // Facecam render if enabled.
  const pieces = R.facecam?.enabled ? facecamPieces(faceEvents, totalDur) : null;
  if (pieces) renderFacecam(pieces, path.join(dir, 'facecam.mp4'));
  else if (R.facecam?.enabled) log('  no facecam clips in assets/reactions/idle, rendering without facecam');

  // 3. Final assembly: xfade/concat segments -> optional facecam -> ASS burn-in -> SFX bus -> ducked music bed -> loudnorm!
  const args = ['-y', '-v', 'error'];
  segInfos.forEach((s) => args.push('-i', path.relative(dir, s.file)));
  let nextIdx = segInfos.length;

  // Deduplicate closely spaced SFX (within 150ms of same type) and cap at 28 events for clean filtergraph.
  sfxQueue.sort((a, b) => a.at - b.at);
  const cleanSfx = [];
  for (const sx of sfxQueue) {
    if (sx.at >= totalDur - 0.15) continue;
    if (cleanSfx.some((q) => q.type === sx.type && Math.abs(q.at - sx.at) < 0.25)) continue;
    cleanSfx.push(sx);
    if (cleanSfx.length >= 28) break;
  }

  const sfxInputs = cleanSfx.map((sx) => {
    const idx = nextIdx++;
    args.push('-i', getSfxFile(sx.type));
    return { ...sx, idx };
  });

  const bedEnabled = plan.musicBed?.enabled !== false && R.musicBed?.enabled !== false;
  let bedIdx = -1;
  if (bedEnabled) {
    bedIdx = nextIdx++;
    args.push('-stream_loop', '-1', '-t', (totalDur + 0.5).toFixed(3), '-i', getMusicBedFile());
  }

  let faceIdx = -1;
  if (pieces) {
    const S = R.facecam.size;
    const B = R.facecam.border;
    faceIdx = nextIdx;
    args.push('-i', 'facecam.mp4');
    args.push('-loop', '1', '-i', circleMask(S, path.join(ASSETS, '.cache', `mask${S}.png`)));
    args.push('-loop', '1', '-i', circleMask(S + B * 2, path.join(ASSETS, '.cache', `mask${S + B * 2}.png`)));
    args.push('-f', 'lavfi', '-i', `color=white:s=${S + B * 2}x${S + B * 2}`);
    nextIdx += 4;
  }

  // Normalize timebase on every video segment so xfade never fails on TB mismatch!
  const parts = [];
  for (let i = 0; i < segInfos.length; i++) {
    const d = segInfos[i].duration;
    const hardCutIn = i > 0 && !segInfos[i].actualTransition ? ',afade=t=in:st=0:d=0.012' : '';
    const hardCutOut = i < segInfos.length - 1 && !segInfos[i + 1].actualTransition ? `,afade=t=out:st=${Math.max(0, d - 0.012).toFixed(3)}:d=0.012` : '';
    parts.push(`[${i}:v]fps=30,setsar=1,format=yuv420p,settb=1/30000,setpts=PTS-STARTPTS[sv${i}]`);
    parts.push(`[${i}:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS${hardCutIn}${hardCutOut}[sa${i}]`);
  }

  // Chain segments with xfade or clean concat.
  let curV = '[sv0]';
  let curA = '[sa0]';
  for (let i = 1; i < segInfos.length; i++) {
    const seg = segInfos[i];
    const nextV = `[mv${i}]`;
    const nextA = `[ma${i}]`;
    if (seg.actualTransition && seg.actualTd > 0) {
      parts.push(`${curV}[sv${i}]xfade=transition=${seg.actualTransition}:duration=${seg.actualTd.toFixed(3)}:offset=${seg.globalStart.toFixed(3)},settb=1/30000${nextV}`);
      parts.push(`${curA}[sa${i}]acrossfade=d=${seg.actualTd.toFixed(3)}:c1=tri:c2=tri${nextA}`);
    } else {
      parts.push(`${curV}[sv${i}]concat=n=2:v=1:a=0,settb=1/30000${nextV}`);
      parts.push(`${curA}[sa${i}]concat=n=2:v=0:a=1${nextA}`);
    }
    curV = nextV;
    curA = nextA;
  }

  // Optional facecam overlay.
  if (pieces) {
    const S = R.facecam.size;
    const B = R.facecam.border;
    const { x, y } = L.facecam;
    parts.push(`[${faceIdx}:v]format=yuva420p[fcv]`);
    parts.push(`[${faceIdx + 1}:v]format=gray[m1]`);
    parts.push(`[fcv][m1]alphamerge[fc]`);
    parts.push(`[${faceIdx + 3}:v]format=yuva420p[ring0]`);
    parts.push(`[${faceIdx + 2}:v]format=gray[m2]`);
    parts.push(`[ring0][m2]alphamerge[ring]`);
    parts.push(`${curV}[ring]overlay=${x - B}:${y - B}:shortest=1[c1]`);
    parts.push(`[c1][fc]overlay=${x}:${y}:eof_action=pass[c2]`);
    curV = '[c2]';
  }

  // Burn ASS captions/HUD.
  parts.push(`${curV}ass=${assName},format=yuv420p[vout]`);

  // Mix SFX bus.
  let mainA = curA;
  if (sfxInputs.length) {
    const sfxLabels = [];
    for (let i = 0; i < sfxInputs.length; i++) {
      const s = sfxInputs[i];
      const lbl = `[sx${i}]`;
      const delayMs = Math.max(0, Math.round(s.at * 1000));
      parts.push(`[${s.idx}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${s.gainDb}dB,adelay=${delayMs}:all=1,apad[sx${i}]`);
      sfxLabels.push(lbl);
    }
    parts.push(`${mainA}${sfxLabels.join('')}amix=inputs=${1 + sfxLabels.length}:duration=first:normalize=0:dropout_transition=0[amix1]`);
    mainA = '[amix1]';
  }

  // Optional subtle ambient bed with sidechain ducking against main audio!
  if (bedIdx >= 0) {
    const bedGain = plan.musicBed?.gainDb ?? -28;
    parts.push(`${mainA}asplit=2[main_pass][main_sc]`);
    parts.push(`[${bedIdx}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${bedGain}dB[bed_lvl]`);
    parts.push(`[bed_lvl][main_sc]sidechaincompress=threshold=0.03:ratio=5:attack=40:release=350:makeup=1[bed_duck]`);
    parts.push(`[main_pass][bed_duck]amix=inputs=2:duration=first:normalize=0:dropout_transition=0[amix2]`);
    mainA = '[amix2]';
  }

  // Broadcast loudness mastering + tiny 20ms start/end anti-click micro-fades for seamless looping!
  const endFadeAt = Math.max(0, totalDur - 0.025).toFixed(3);
  parts.push(`${mainA}loudnorm=I=-14:TP=-1.5:LRA=9,afade=t=in:st=0:d=0.018,afade=t=out:st=${endFadeAt}:d=0.025[aout]`);

  // Pass filtergraph via FFmpeg 7+ universal file syntax (-/filter_complex) or inline when compact.
  const filterText = parts.join(';\n');
  const filterFile = path.join(dir, '.filter_final.txt');
  fs.writeFileSync(filterFile, filterText);
  const filterArgs = filterText.length > 12000
    ? ['-/filter_complex', path.basename(filterFile)]
    : ['-filter_complex', parts.join(';')];

  run('ffmpeg', [
    ...args, ...filterArgs,
    '-map', '[vout]', '-map', '[aout]', '-t', totalDur.toFixed(3),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-maxrate', '6M', '-bufsize', '12M',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', outName,
  ], { cwd: dir });

  fs.rmSync(filterFile, { force: true });
  if (!keepSegments) fs.rmSync(segDir, { recursive: true, force: true });

  const outPath = path.join(dir, outName);
  const finalDur = probe(outPath).duration || totalDur;
  return { file: outPath, duration: finalDur, plan };
}
