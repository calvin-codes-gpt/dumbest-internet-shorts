import fs from 'node:fs';
import path from 'node:path';
import { ROOT, config, requireEnv, run, safeVoiceId, safeWhisperModel, safeWhisperLanguage } from './lib.mjs';

// ElevenLabs text-to-speech in your cloned voice. The key comes with your ElevenLabs plan and spends its monthly credits.
export async function synthesize(text, outMp3) {
  const v = config.voice;
  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${safeVoiceId(requireEnv('ELEVENLABS_VOICE_ID'))}/with-timestamps`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'xi-api-key': requireEnv('ELEVENLABS_API_KEY') },
    body: JSON.stringify({
      text,
      model_id: v.modelId,
      voice_settings: { stability: v.stability, similarity_boost: v.similarity, style: v.style },
    }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`ElevenLabs TTS: ${JSON.stringify(j).slice(0, 500)}`);
  fs.writeFileSync(outMp3, Buffer.from(j.audio_base64, 'base64'));
  return toWords(j.alignment || j.normalized_alignment);
}

function toWords({ characters, character_start_times_seconds: starts, character_end_times_seconds: ends }) {
  const words = [];
  let cur = null;
  characters.forEach((ch, i) => {
    if (/\s/.test(ch)) {
      if (cur) words.push(cur);
      cur = null;
    } else if (!cur) {
      cur = { text: ch, start: starts[i], end: ends[i] };
    } else {
      cur.text += ch;
      cur.end = ends[i];
    }
  });
  if (cur) words.push(cur);
  return words;
}

const srtTime = (s) => {
  const [h, m, rest] = s.split(':');
  const [sec, ms] = rest.split(',');
  return Number(h) * 3600 + Number(m) * 60 + Number(sec) + Number(ms) / 1000;
};

// Free local transcription (whisper.cpp inside ffmpeg). Segment timings are spread across words by letter count.
// Cached as transcript.json beside the clip.
export async function transcribe(mediaFile) {
  const cache = path.join(path.dirname(mediaFile), 'transcript.json');
  if (fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache, 'utf8'));
  const tools = path.join(ROOT, 'tools');
  const model = safeWhisperModel(config.voice.whisperModel);
  const language = safeWhisperLanguage(config.voice.whisperLanguage);
  if (!fs.existsSync(path.join(tools, model))) throw new Error(`Whisper model missing: tools/${model}. Run npm run setup.`);
  const audio = path.join(tools, 'stt-input.wav');
  const srt = path.join(tools, 'stt-out.srt');
  fs.rmSync(srt, { force: true });
  run('ffmpeg', ['-y', '-v', 'error', '-i', mediaFile, '-vn', '-ac', '1', '-ar', '16000', audio]);
  run('ffmpeg', ['-y', '-v', 'error', '-i', 'stt-input.wav', '-af', `whisper=model=${model}:language=${language}:format=srt:destination=stt-out.srt:use_gpu=false`, '-f', 'null', '-'], { cwd: tools });
  const segs = fs.existsSync(srt)
    ? fs.readFileSync(srt, 'utf8').split(/\r?\n\r?\n/).map((b) => {
        const m = b.match(/(\d+:\d+:\d+,\d+) --> (\d+:\d+:\d+,\d+)\r?\n([\s\S]+)/);
        return m ? { start: srtTime(m[1]), end: srtTime(m[2]), text: m[3].replace(/\s+/g, ' ').trim() } : null;
      }).filter((s) => s && s.text && !/^\[.*\]$|^\(.*\)$/.test(s.text))
    : [];
  segs.sort((a, b) => a.start - b.start);
  const words = [];
  let floor = 0;
  for (const s of segs) {
    const start = Math.max(s.start, floor);
    const end = Math.max(s.end, start + 0.3);
    const toks = s.text.split(' ');
    const total = toks.reduce((n, t) => n + t.length + 1, 0);
    let t = start;
    for (const tok of toks) {
      const d = ((tok.length + 1) / total) * (end - start);
      words.push({ text: tok, start: t, end: t + d });
      t += d;
    }
    floor = end;
  }
  fs.writeFileSync(cache, JSON.stringify(words));
  fs.rmSync(audio, { force: true });
  fs.rmSync(srt, { force: true });
  return words;
}
