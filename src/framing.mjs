// Smart clip framing analysis: probes dimensions, detects black letterbox/pillarbox bars,
// detects blurred vertical sidebars inside 16:9 compilations, and flags low-res sources for gentle enhancement.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { run } from './lib.mjs';

export function probeVideoMeta(file) {
  const j = JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]));
  const v = j.streams.find((s) => s.codec_type === 'video');
  const a = j.streams.find((s) => s.codec_type === 'audio');
  const duration = Number(j.format?.duration || 0);
  // Respect rotation displaymatrix if present (rare with yt-dlp mp4, but safe to handle).
  let width = Number(v?.width || 1080);
  let height = Number(v?.height || 1920);
  const rot = v?.side_data_list?.find((d) => typeof d.rotation === 'number')?.rotation || Number(v?.tags?.rotate || 0);
  if (Math.abs(rot) === 90 || Math.abs(rot) === 270) [width, height] = [height, width];
  return {
    width,
    height,
    ar: width / Math.max(1, height),
    duration,
    hasAudio: Boolean(a),
    isVideo: Boolean(v) && duration > 0.5 && !/^(png|mjpeg|webp|bmp)$/.test(v.codec_name),
  };
}

function detectBlackBars(file, t, origW, origH) {
  const r = spawnSync('ffmpeg', [
    '-v', 'info', '-ss', t.toFixed(2), '-t', '0.6', '-i', file,
    '-vf', 'cropdetect=limit=24:round=2:reset=0', '-f', 'null', '-',
  ], { encoding: 'utf8', maxBuffer: 1 << 22 });
  const matches = [...(r.stderr || '').matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
  if (!matches.length) return null;
  const [, w, h, x, y] = matches.at(-1).map(Number);
  // Only accept meaningful bar removal (>3% trimmed and remaining area >= 45% of original).
  if (w < origW * 0.45 || h < origH * 0.45) return null;
  const trimmedW = (origW - w) / origW;
  const trimmedH = (origH - h) / origH;
  if (trimmedW < 0.03 && trimmedH < 0.03) return null;
  return { w, h, x, y };
}

// Detects blurred vertical sidebars in a landscape video (e.g., 9:16 TikTok/Reels compiled into 16:9 YouTube).
function detectBlurredPillarboxFrame(file, t) {
  const W = 192;
  const H = 108;
  const r = spawnSync('ffmpeg', [
    '-v', 'error', '-ss', t.toFixed(2), '-i', file, '-vframes', '1',
    '-vf', `scale=${W}:${H}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ], { maxBuffer: 1 << 20 });
  const buf = r.stdout;
  if (!buf || buf.length < W * H) return null;

  const colSharp = new Float64Array(W);
  const colStep = new Float64Array(W);
  for (let x = 1; x < W - 1; x++) {
    let sh = 0;
    let st = 0;
    for (let y = 2; y < H - 2; y++) {
      const i = y * W + x;
      sh += Math.abs(buf[i] - buf[i - 1]) + Math.abs(buf[i] - buf[i - W]);
      st += Math.abs(buf[i] - buf[i - 1]);
    }
    colSharp[x] = sh / (H - 4);
    colStep[x] = st / (H - 4);
  }
  const avg = (a, b) => {
    let s = 0;
    for (let i = a; i < b; i++) s += colSharp[i];
    return s / Math.max(1, b - a);
  };
  const leftSh = avg(2, Math.floor(W * 0.2));
  const midSh = avg(Math.floor(W * 0.36), Math.floor(W * 0.64));
  const rightSh = avg(Math.floor(W * 0.8), W - 2);
  if (midSh < 6) return null;
  const ratio = ((leftSh + rightSh) / 2) / midSh;
  if (ratio > 0.36) return null;

  // Search for symmetric seam pair (margin from 16% to 38% on each side).
  let bestMargin = 0;
  let bestScore = 0;
  const minM = Math.floor(W * 0.16);
  const maxM = Math.floor(W * 0.38);
  for (let m = minM; m <= maxM; m++) {
    // Allow +/- 2px asymmetry tolerance in the source edit.
    const lPeak = Math.max(colStep[m - 1], colStep[m], colStep[m + 1]);
    const rx = W - 1 - m;
    const rPeak = Math.max(colStep[rx - 1], colStep[rx], colStep[rx + 1]);
    // Also verify sharpness jumps sharply inside vs outside the seam.
    const outSh = (avg(2, Math.max(3, m - 2)) + avg(Math.min(W - 3, rx + 2), W - 2)) / 2;
    const inSh = avg(m + 3, rx - 3);
    const jump = inSh / Math.max(1, outSh);
    const score = (lPeak + rPeak) * Math.min(4, jump);
    if (lPeak > 14 && rPeak > 14 && jump > 2.2 && score > bestScore) {
      bestScore = score;
      bestMargin = m;
    }
  }
  if (!bestMargin) return null;
  return { marginFrac: bestMargin / W, ratio };
}

// Analyzes framing for a specific time window [start, end] of a clip.
export function analyzeCutFraming(file, meta, start = 0, end = null) {
  const dur = meta.duration || 5;
  const s = Math.max(0, Math.min(start, dur - 0.2));
  const e = Math.min(dur, end ?? dur);
  const mid = s + (e - s) * 0.5;
  const samples = meta.isVideo
    ? [s + (e - s) * 0.25, mid, s + (e - s) * 0.75].map((t) => Math.max(0, Math.min(dur - 0.1, t)))
    : [0];

  let crop = { w: meta.width, h: meta.height, x: 0, y: 0 };
  let mode = meta.ar <= 0.74 ? 'full_bleed' : 'framed_card';
  let sourceType = meta.ar <= 0.74 ? 'vertical' : 'landscape';

  if (meta.isVideo) {
    // 1. Check black bars on the midpoint frame.
    const black = detectBlackBars(file, mid, meta.width, meta.height);
    if (black) {
      crop = black;
      const newAr = crop.w / Math.max(1, crop.h);
      if (newAr <= 0.74) {
        mode = 'full_bleed';
        sourceType = 'black_pillarboxed_vertical';
      }
    }

    // 2. If still landscape, test for blurred vertical sidebars (common in YouTube fail compilations).
    if (mode === 'framed_card' && crop.w / Math.max(1, crop.h) >= 1.35) {
      const hits = samples.map((t) => detectBlurredPillarboxFrame(file, t)).filter(Boolean);
      if (hits.length >= 2) {
        hits.sort((a, b) => a.marginFrac - b.marginFrac);
        const margin = hits[Math.floor(hits.length / 2)].marginFrac;
        // Inset by 1% extra so blurred seam pixels never bleed into the cropped edge.
        const inset = Math.min(0.4, margin + 0.012);
        const cx = Math.round((meta.width * inset) / 2) * 2;
        const cw = Math.round((meta.width - cx * 2) / 2) * 2;
        if (cw >= meta.width * 0.26) {
          crop = { w: cw, h: meta.height, x: cx, y: 0 };
          const croppedAr = cw / Math.max(1, meta.height);
          mode = croppedAr <= 0.88 ? 'full_bleed' : 'framed_card';
          sourceType = 'blur_pillarboxed_vertical';
        }
      }
    }
  }

  const effW = crop.w;
  const effH = crop.h;
  const effAr = effW / Math.max(1, effH);
  const lowRes = effW < 480 || effH < 480;

  return {
    width: meta.width,
    height: meta.height,
    crop,
    effW,
    effH,
    effAr: Number(effAr.toFixed(3)),
    mode, // 'full_bleed' | 'framed_card'
    sourceType,
    lowRes,
  };
}

export function getCachedClipMeta(file) {
  const cache = path.join(path.dirname(file), 'framing-meta.json');
  try {
    const stat = fs.statSync(file);
    if (fs.existsSync(cache)) {
      const data = JSON.parse(fs.readFileSync(cache, 'utf8'));
      if (data.size === stat.size && data.width && data.height) return data;
    }
    const meta = probeVideoMeta(file);
    const out = { ...meta, size: stat.size };
    fs.writeFileSync(cache, JSON.stringify(out, null, 2));
    return out;
  } catch {
    return probeVideoMeta(file);
  }
}
