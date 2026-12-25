// Offline, zero-API sound design library: synthesizes crisp, broadcast-style SFX & a subtle ambient bed
// into assets/sfx/ as 48kHz stereo WAVs (cached on disk). Drop custom .wav/.mp3 into assets/sfx/custom/
// or assets/music/ to override with your own CC0/licensed files at any time.
import fs from 'node:fs';
import path from 'node:path';
import { ASSETS } from './lib.mjs';

const SR = 48000;
const SFX_VERSION = 'v2';
export const SFX_DIR = path.join(ASSETS, 'sfx');
export const CUSTOM_SFX_DIR = path.join(SFX_DIR, 'custom');
export const MUSIC_DIR = path.join(ASSETS, 'music');

export const SFX_TYPES = ['whoosh', 'swoosh', 'boom', 'pop', 'ding', 'riser', 'glitch', 'thud'];

// Deterministic PRNG so synthesized SFX are identical across runs.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function writeWavStereo(file, left, right) {
  const n = left.length;
  const buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 4, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    const l = Math.max(-1, Math.min(1, left[i]));
    const r = Math.max(-1, Math.min(1, right[i]));
    buf.writeInt16LE(Math.round(l * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(r * 32767), 44 + i * 4 + 2);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
}

function normalizePeak(left, right, peak = 0.85) {
  let max = 1e-6;
  for (let i = 0; i < left.length; i++) {
    const a = Math.abs(left[i]);
    const b = Math.abs(right[i]);
    if (a > max) max = a;
    if (b > max) max = b;
  }
  const g = peak / max;
  for (let i = 0; i < left.length; i++) {
    left[i] *= g;
    right[i] *= g;
  }
}

// Simple time-varying resonant 2-pole state-variable filter (clean, smooth sweeps without clicks).
function makeSvf() {
  let ic1eq = 0;
  let ic2eq = 0;
  return (v0, cutoffHz, q) => {
    const g = Math.tan((Math.PI * Math.min(SR * 0.45, Math.max(20, cutoffHz))) / SR);
    const k = 1 / Math.max(0.5, q);
    const a1 = 1 / (1 + g * (g + k));
    const a2 = g * a1;
    const a3 = g * a2;
    const v3 = v0 - ic2eq;
    const v1 = a1 * ic1eq + a2 * v3;
    const v2 = ic2eq + a2 * ic1eq + a3 * v3;
    ic1eq = 2 * v1 - ic1eq;
    ic2eq = 2 * v2 - ic2eq;
    return { lp: v2, bp: v1, hp: v0 - k * v1 - v2 };
  };
}

// Paul Kellet pink-noise approximation.
function makePink(seed) {
  const rand = mulberry32(seed);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  return () => {
    const w = rand() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520;
    b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.0168980;
    const out = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
    return out;
  };
}

function synthWhoosh(dur, fLow, fHigh, seed) {
  const n = Math.round(dur * SR);
  const L = new Float64Array(n);
  const R = new Float64Array(n);
  const pinkL = makePink(seed);
  const pinkR = makePink(seed + 101);
  const svfL = makeSvf();
  const svfR = makeSvf();
  const lpL = makeSvf();
  const lpR = makeSvf();
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const u = i / n;
    // Asymmetric swell peaking around 45% through for a tight whip-pan feel.
    const env = Math.pow(Math.sin(Math.PI * Math.pow(u, 0.82)), 1.6);
    const freq = fLow + (fHigh - fLow) * Math.pow(Math.sin(Math.PI * u), 1.35);
    // Subtle airy sub-body for warmth.
    const subF = 110 + 95 * Math.sin(Math.PI * u);
    phase += (2 * Math.PI * subF) / SR;
    const body = Math.sin(phase) * 0.12 * env;
    // Gentle left-to-right stereo movement.
    const pan = 0.5 + 0.25 * (u * 2 - 1);
    const airL = lpL(svfL(pinkL(), freq, 1.4).bp, 3800, 0.7).lp;
    const airR = lpR(svfR(pinkR(), freq * 1.04, 1.4).bp, 3800, 0.7).lp;
    L[i] = (airL * env * (1.15 - pan * 0.35) + body);
    R[i] = (airR * env * (0.8 + pan * 0.35) + body);
  }
  normalizePeak(L, R, 0.78);
  return [L, R];
}

function synthBoom() {
  const dur = 0.62;
  const n = Math.round(dur * SR);
  const L = new Float64Array(n);
  const R = new Float64Array(n);
  const pink = makePink(77);
  const lp = makeSvf();
  let ph1 = 0, ph2 = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const atk = Math.min(1, t / 0.005);
    const env = atk * Math.exp(-t * 5.2) * (1 - Math.pow(t / dur, 4));
    const f = 34 + 62 * Math.exp(-t * 16);
    ph1 += (2 * Math.PI * f) / SR;
    ph2 += (2 * Math.PI * f * 2.0) / SR;
    // Warm soft-clipped sub + tight low transient thump.
    const sub = Math.tanh((Math.sin(ph1) * 1.3 + Math.sin(ph2) * 0.25) * 1.25);
    const click = lp(pink(), 320, 0.8).lp * Math.exp(-t * 35) * 0.9;
    const s = (sub * env + click * atk) * 0.9;
    L[i] = s;
    R[i] = s;
  }
  normalizePeak(L, R, 0.88);
  return [L, R];
}

function synthThud() {
  const dur = 0.28;
  const n = Math.round(dur * SR);
  const L = new Float64Array(n);
  const R = new Float64Array(n);
  const pink = makePink(91);
  const lp = makeSvf();
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const atk = Math.min(1, t / 0.003);
    const env = atk * Math.exp(-t * 14);
    const f = 52 + 95 * Math.exp(-t * 28);
    ph += (2 * Math.PI * f) / SR;
    const s = Math.tanh((Math.sin(ph) * 1.15 + lp(pink(), 450, 0.7).lp * Math.exp(-t * 40)) * 1.2) * env;
    L[i] = s;
    R[i] = s;
  }
  normalizePeak(L, R, 0.82);
  return [L, R];
}

function synthPop() {
  const dur = 0.13;
  const n = Math.round(dur * SR);
  const L = new Float64Array(n);
  const R = new Float64Array(n);
  let ph1 = 0, ph2 = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const atk = Math.min(1, t / 0.004);
    const env = atk * Math.exp(-t * 34);
    // Crisp upward pitch-snap bubble/UI pop.
    const f = 420 + 540 * (1 - Math.exp(-t * 55));
    ph1 += (2 * Math.PI * f) / SR;
    ph2 += (2 * Math.PI * f * 2.01) / SR;
    const s = (Math.sin(ph1) * 0.82 + Math.sin(ph2) * 0.18 * Math.exp(-t * 60)) * env;
    L[i] = s;
    R[i] = s;
  }
  normalizePeak(L, R, 0.72);
  return [L, R];
}

function synthDing() {
  const dur = 0.55;
  const n = Math.round(dur * SR);
  const L = new Float64Array(n);
  const R = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const atk = Math.min(1, t / 0.004);
    const base = 880; // A5 soft chime
    const s = atk * (
      Math.sin(2 * Math.PI * base * t) * Math.exp(-t * 6.5) * 0.65 +
      Math.sin(2 * Math.PI * base * 2.0 * t) * Math.exp(-t * 11) * 0.25 +
      Math.sin(2 * Math.PI * base * 3.01 * t) * Math.exp(-t * 18) * 0.1
    );
    L[i] = s;
    R[i] = s * 0.98;
  }
  normalizePeak(L, R, 0.65);
  return [L, R];
}

function synthRiser() {
  const dur = 0.75;
  const n = Math.round(dur * SR);
  const L = new Float64Array(n);
  const R = new Float64Array(n);
  const pinkL = makePink(303);
  const pinkR = makePink(404);
  const svfL = makeSvf();
  const svfR = makeSvf();
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const u = i / n;
    const fadeOut = u > 0.92 ? (1 - u) / 0.08 : 1;
    const env = Math.pow(u, 2.2) * fadeOut;
    const freq = 220 + 2200 * Math.pow(u, 1.8);
    const toneF = 160 + 240 * Math.pow(u, 2.0);
    ph += (2 * Math.PI * toneF) / SR;
    const tone = Math.sin(ph) * 0.12 * env;
    L[i] = svfL(pinkL(), freq, 2.2).bp * env + tone;
    R[i] = svfR(pinkR(), freq * 1.03, 2.2).bp * env + tone;
  }
  normalizePeak(L, R, 0.72);
  return [L, R];
}

function synthGlitch() {
  const dur = 0.17;
  const n = Math.round(dur * SR);
  const L = new Float64Array(n);
  const R = new Float64Array(n);
  const rand = mulberry32(808);
  const bp = makeSvf();
  let hold = 0;
  for (let i = 0; i < n; i++) {
    const u = i / n;
    const gate = (Math.floor(u * 9) % 2 === 0) ? 1 : 0.15;
    if (i % 26 === 0) hold = rand() * 2 - 1;
    const env = Math.sin(Math.PI * u) * gate;
    const s = bp(hold, 1200 + 1800 * u, 1.5).bp * env;
    L[i] = s;
    R[i] = s * (u < 0.5 ? 0.7 : 1.0);
  }
  normalizePeak(L, R, 0.65);
  return [L, R];
}

// Warm, ultra-understated minimal lo-fi/commentary ambient pulse (16s seamless loop at 90 BPM).
// Low-passed below 1.2kHz so it sits cleanly underneath voiceover without ever distracting.
function synthSubtleBed() {
  const bpm = 90;
  const beatDur = 60 / bpm; // 0.6667s
  const bars = 6; // 24 beats = 16.0s exact seamless loop
  const dur = bars * 4 * beatDur;
  const n = Math.round(dur * SR);
  const L = new Float64Array(n);
  const R = new Float64Array(n);
  const pink = makePink(999);
  const lpL = makeSvf();
  const lpR = makeSvf();

  // Warm muted chords: Dm9 -> Bbmaj7 -> Gm9 -> A7sus4 -> Dm9 -> C6 (2 bars / 4 beats each)
  const chords = [
    [146.83, 220.0, 261.63, 329.63],
    [116.54, 174.61, 220.0, 293.66],
    [98.00, 146.83, 174.61, 220.0],
    [110.00, 164.81, 196.0, 293.66],
    [146.83, 220.0, 261.63, 329.63],
    [130.81, 196.0, 220.0, 261.63],
  ];
  const barSamples = Math.round(4 * beatDur * SR);
  const beatSamples = Math.round(beatDur * SR);

  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const barIdx = Math.min(chords.length - 1, Math.floor(i / barSamples));
    const barPos = (i % barSamples) / barSamples;
    const chord = chords[barIdx];

    // Smooth chord swell envelope per bar (seamless across bar boundaries).
    const barEnv = Math.sin(Math.PI * Math.min(1, barPos / 0.12) * 0.5) *
      (barPos > 0.88 ? Math.sin(Math.PI * ((1 - barPos) / 0.12) * 0.5) : 1);

    let padL = 0, padR = 0;
    for (let k = 0; k < chord.length; k++) {
      const f = chord[k];
      const detune = (k % 2 === 0 ? 1.0012 : 0.9988);
      const w = k === 0 ? 0.36 : 0.2;
      padL += Math.sin(2 * Math.PI * f * t) * w;
      padR += Math.sin(2 * Math.PI * f * detune * t + 0.4 * k) * w;
    }
    padL *= barEnv * 0.45;
    padR *= barEnv * 0.45;

    // Very soft muted pulse on beats 1 & 3 (gives subtle forward momentum).
    const beatInBar = Math.floor((i % barSamples) / beatSamples);
    const beatT = (i % beatSamples) / SR;
    let pulse = 0;
    if (beatInBar === 0 || beatInBar === 2) {
      const pf = 55 + 32 * Math.exp(-beatT * 24);
      pulse = Math.sin(2 * Math.PI * pf * beatT) * Math.exp(-beatT * 14) * 0.28;
    }
    // Tiny soft brush tick on off-beats.
    const halfBeatT = (i % Math.round(beatSamples / 2)) / SR;
    const brush = pink() * Math.exp(-halfBeatT * 75) * 0.06;

    // Gentle lowpass filter so bed never competes with speech formants (1-4kHz).
    const outL = lpL(padL + pulse + brush, 950, 0.7).lp;
    const outR = lpR(padR + pulse + brush * 0.9, 950, 0.7).lp;
    L[i] = outL;
    R[i] = outR;
  }
  // Crossfade last 40ms with start for guaranteed zero-click loop.
  const xf = Math.round(0.04 * SR);
  for (let i = 0; i < xf; i++) {
    const a = i / xf;
    const j = n - xf + i;
    L[j] = L[j] * (1 - a) + L[i] * a;
    R[j] = R[j] * (1 - a) + R[i] * a;
  }
  normalizePeak(L, R, 0.55);
  return [L, R];
}

export function ensureSfxLibrary() {
  fs.mkdirSync(SFX_DIR, { recursive: true });
  const stamp = path.join(SFX_DIR, `.version-${SFX_VERSION}`);
  const needed = [...SFX_TYPES, 'bed_subtle'].map((n) => path.join(SFX_DIR, `${n}.wav`));
  if (fs.existsSync(stamp) && needed.every((f) => fs.existsSync(f))) return;

  writeWavStereo(path.join(SFX_DIR, 'whoosh.wav'), ...synthWhoosh(0.30, 240, 1450, 11));
  writeWavStereo(path.join(SFX_DIR, 'swoosh.wav'), ...synthWhoosh(0.17, 360, 1950, 29));
  writeWavStereo(path.join(SFX_DIR, 'boom.wav'), ...synthBoom());
  writeWavStereo(path.join(SFX_DIR, 'thud.wav'), ...synthThud());
  writeWavStereo(path.join(SFX_DIR, 'pop.wav'), ...synthPop());
  writeWavStereo(path.join(SFX_DIR, 'ding.wav'), ...synthDing());
  writeWavStereo(path.join(SFX_DIR, 'riser.wav'), ...synthRiser());
  writeWavStereo(path.join(SFX_DIR, 'glitch.wav'), ...synthGlitch());
  writeWavStereo(path.join(SFX_DIR, 'bed_subtle.wav'), ...synthSubtleBed());
  fs.writeFileSync(stamp, `${SFX_VERSION}\n`);
}

export function getSfxFile(type) {
  ensureSfxLibrary();
  const clean = SFX_TYPES.includes(type) ? type : 'whoosh';
  if (fs.existsSync(CUSTOM_SFX_DIR)) {
    for (const ext of ['.wav', '.mp3', '.ogg', '.m4a']) {
      const custom = path.join(CUSTOM_SFX_DIR, `${clean}${ext}`);
      if (fs.existsSync(custom)) return custom;
    }
  }
  return path.join(SFX_DIR, `${clean}.wav`);
}

export function getMusicBedFile() {
  ensureSfxLibrary();
  if (fs.existsSync(MUSIC_DIR)) {
    const custom = fs.readdirSync(MUSIC_DIR).filter((f) => /\.(wav|mp3|m4a|ogg|flac)$/i.test(f)).sort();
    if (custom.length) return path.join(MUSIC_DIR, custom[0]);
  }
  return path.join(SFX_DIR, 'bed_subtle.wav');
}
