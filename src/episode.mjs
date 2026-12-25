// Builds one episode from analysed clips: plan -> script -> voice -> edit director -> subtitles -> render -> meta.json
// Usage: node src/episode.mjs [--slot midday|night] [--mode compilation|story] [--no-direct]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { parseJson, write } from './ai.mjs';
import { DATA, EPISODES, config, loadPool, log, nextSlotTime, readJson, savePool, slug, writeJson } from './lib.mjs';
import { directEpisode, findCleanLoopCut } from './director.mjs';
import { renderEpisode } from './render.mjs';
import { synthesize, transcribe } from './voice.mjs';

const E = config.edit;
const PLATFORM = { twitter: 'X', facebook: 'Facebook', tiktok: 'TikTok', reddit: 'Reddit', youtube: 'YouTube', instagram: 'Instagram', vine: 'Vine', image: 'the web' };

const score = (c) => {
  const a = c.analysis;
  return a.funny + a.interesting * 0.6 + a.energy * 0.4 + (c.priority ? 3 : 0) + (c.era === 'new' ? 0.5 : 0);
};

function window(c, maxLen) {
  const a = c.analysis;
  let start = a.bestIn;
  let end = c.isVideo ? a.bestOut : E.imageSeconds;
  if (end - start > maxLen) {
    start = Math.max(a.bestIn, a.peak - maxLen * 0.45);
    end = Math.min(a.bestOut, start + maxLen);
  }
  return { start, end };
}

// Orders middle clips to build a deliberate Shorts retention curve:
// strong high-energy opener after A -> escalate -> peak absurdity -> contrast/payoff -> historical/deadpan lead into loop!
function orderForRetentionCurve(middle) {
  if (middle.length <= 2) return middle;
  const byEnergy = [...middle].sort((a, b) => (b.analysis.energy + b.analysis.funny) - (a.analysis.energy + a.analysis.funny));
  const historic = middle.filter((c) => c.analysis.category === 'historic');
  const pool = [...byEnergy];
  const ordered = [];

  // Put a high-energy punchy clip first right after the hook opener.
  ordered.push(pool.shift());

  // Save one historic/deadpan contrast clip for the penultimate slot (great thematic bridge before looping).
  let penult = null;
  if (historic.length && pool.includes(historic[0]) && pool.length >= 2) {
    penult = historic[0];
    pool.splice(pool.indexOf(penult), 1);
  }

  // Alternate high/medium energy so the middle builds to a peak instead of front-loading everything.
  const remaining = [...pool].sort((a, b) => score(a) - score(b)); // low -> high escalation
  ordered.push(...remaining);
  if (penult) ordered.push(penult);
  return ordered;
}

function pickCompilation(ready) {
  const openers = ready.filter((c) => c.isVideo && c.analysis.bestOut - c.analysis.bestIn >= 8).sort((a, b) => score(b) - score(a));
  const A = openers[0];
  if (!A) return null;
  const sim = (c) => (c.analysis.vibe || []).filter((v) => (A.analysis.vibe || []).includes(v)).length * 2 - Math.abs(c.analysis.energy - A.analysis.energy) + score(c) * 0.35;
  const rest = ready.filter((c) => c !== A).sort((a, b) => sim(b) - sim(a));
  const middle = [];
  let total = Math.min(E.maxClipSeconds, A.analysis.bestOut - A.analysis.bestIn);
  for (const c of rest) {
    if (total >= E.targetSeconds) break;
    const w = window(c, Math.min(E.maxClipSeconds, 24));
    total += (w.end - w.start) + E.bridgeEstimate;
    middle.push(c);
  }
  const ordered = [A, ...orderForRetentionCurve(middle)];
  return { clips: ordered, estimate: total };
}

function clipBrief(c, label) {
  const a = c.analysis;
  const w = window(c, E.maxClipSeconds);
  return `### Clip ${label}  (${c.isVideo ? 'video' : 'image'}, using ${w.start.toFixed(1)}s-${w.end.toFixed(1)}s)
Posted by ${c.uploader} on ${c.platformLabel}${c.uploadDate ? `, ${c.uploadDate}` : ''}. Category: ${a.category}. Audio is the joke: ${a.audioIsKey ? 'YES (do not talk over it)' : 'no'}.
Summary: ${a.summary}
What happens: ${(a.whatHappens || []).map((e) => `[${e.t}s] ${e.event}`).join(' ')}
${a.speech ? `Speech/on-screen text: ${a.speech}\n` : ''}${a.aiTells?.length ? `AI tells: ${a.aiTells.join('; ')}\n` : ''}${a.historicalParallel ? `Historical parallel: ${a.historicalParallel}\n` : ''}Researcher's angles: ${(a.scriptIdeas || []).join(' | ')}`;
}

const RULES = `Persona: ${config.persona}
Voice rules: you are the host speaking in your own cloned voice. Short punchy spoken sentences, British-friendly but globally understandable. Add something the clips don't: a joke, an observation, context, a real historical parallel. Never just narrate what's visible. Never insult private individuals or target appearance, race, religion, gender, sexuality or disability; punch at the absurdity. Write numbers the way they're spoken. If unsure a fact is true, don't state it.
Titles: under 70 characters, curiosity without lying, end with #shorts.`;

async function scriptCompilation(clips) {
  const labels = clips.map((_, i) => String.fromCharCode(65 + i));
  const middleLabels = labels.slice(1);
  const subIdx = Math.max(0, Math.floor(middleLabels.length / 2));
  const subLabel = middleLabels[subIdx] || middleLabels[0];

  const system = `You write voiceover for a looping YouTube Shorts compilation (up to 3 minutes) about the dumbest things on the internet.
${RULES}
Edit structure (fixed): the video OPENS mid-way through Clip A at its juiciest moment with NO voiceover (only on-screen hook text), then plays Clips ${middleLabels.join(', ')} each preceded by ONE short spoken bridge line tailored specifically to THAT clip, then ENDS with the first half of Clip A so it loops seamlessly back to the start. Never mention the loop or say "back to" Clip A.
CRITICAL: Return an object for EVERY clip in [${middleLabels.join(', ')}], keyed by its exact letter! Do NOT shift or add extra items.
Each bridge: 7-18 words, sharp and directly tied to the specific clip it introduces (or contrasting it with the previous clip).
For Clip ${subLabel}'s bridge ONLY, naturally weave a short in-persona subscribe nudge INTO that clip's line (so it still introduces Clip ${subLabel}, e.g., "Subscribe while we excavate this next piece of history..."). Never say "smash that button".
Return ONLY JSON: {
  "hookText": "max 7 punchy words on-screen over the opening",
  "bridges": [{"clip": "${middleLabels[0] || 'B'}", "vo": "..."}],
  "subscribeTexts": ["2 very short uppercase on-screen pop-ups, e.g. LIKE IF THIS HURT", "SUBSCRIBE FOR DAILY DAMAGE"],
  "title": string,
  "description": "1-2 sentences",
  "tags": ["max 12"]
}`;
  const user = clips.map((c, i) => clipBrief(c, labels[i])).join('\n\n');
  const s = parseJson(await write(system, user));
  if (!Array.isArray(s.bridges)) throw new Error('writer returned no bridges');

  // Support keyed [{clip, vo}] (preferred) with safe fallback if model returns plain strings.
  const bridgeByLabel = new Map();
  s.bridges.forEach((item, idx) => {
    if (typeof item === 'string') bridgeByLabel.set(middleLabels[idx], item);
    else if (item?.clip) bridgeByLabel.set(String(item.clip).trim().toUpperCase(), String(item.vo || ''));
  });
  s.bridgesOrdered = middleLabels.map((lbl, idx) => bridgeByLabel.get(lbl) ?? (typeof s.bridges[idx] === 'string' ? s.bridges[idx] : s.bridges[idx]?.vo || ''));
  return s;
}

async function scriptStory(main, others) {
  const system = `You write a longer single-story YouTube Short (60-170 seconds) about one dumb/fascinating internet moment, optionally linked to a second clip.
${RULES}
Structure: start with a spoken hook (max 12 words) over the clip's most striking moment, then walk through the story in beats: each beat is a time range of a clip plus the line spoken right BEFORE that range plays. Build to a payoff (the twist, the real historical parallel, or why it matters now), and make the final line connect back to the opening so the loop feels natural. One beat line in the middle asks viewers to subscribe, in persona.
If one of the candidate clips is genuinely the same story or a strong parallel, you may use it as clip B; otherwise only use A.
Return ONLY JSON: {"hookText": "max 7 words on-screen", "beats": [{"clip": "A" | "B", "start": seconds, "end": seconds, "vo": "line spoken before this range (may be empty)"}], "secondClipKey": "key of clip B or null", "subscribeTexts": [2 short pop-ups], "title": string, "description": string, "tags": [max 12]}`;
  const user = `${clipBrief(main, 'A')}\nFull clip length: ${main.duration?.toFixed?.(1) || '?'}s\n\nCandidate clip B options:\n${others.map((c) => `- key "${c.key}": ${c.analysis.summary} (${c.analysis.category}, ${window(c, 60).start.toFixed(1)}-${window(c, 60).end.toFixed(1)}s usable)`).join('\n') || 'none'}`;
  return parseJson(await write(system, user));
}

async function voice(text, dir, i) {
  if (!text?.trim()) return null;
  const file = path.join(dir, `vo-${String(i).padStart(2, '0')}.mp3`);
  const words = await synthesize(text.trim(), file);
  return { file, words, dur: words.at(-1)?.end ?? 0, text: text.trim() };
}

export async function buildEpisode({ slot = 'midday', mode, useDirector = true } = {}) {
  const pool = loadPool();
  const history = readJson(path.join(DATA, 'episodes.json'), []);
  mode ||= (history.length + 1) % E.storyEvery === 0 ? 'story' : 'compilation';
  const ready = Object.entries(pool)
    .filter(([, c]) => c.status === 'ready' && c.analysis)
    .map(([key, c]) => Object.assign(c, { key, platformLabel: PLATFORM[key.split(':')[0]] || key.split(':')[0] }));

  const publishAt = nextSlotTime(slot);
  const day = publishAt.toISOString().slice(0, 10);
  let beats;
  let s;

  if (mode === 'story') {
    const main = ready.filter((c) => c.isVideo && c.analysis.storyPotential >= E.minStoryPotential).sort((a, b) => b.analysis.storyPotential - a.analysis.storyPotential || score(b) - score(a))[0];
    if (!main) {
      log('no clip with enough story potential yet, making a compilation instead');
      return buildEpisode({ slot, mode: 'compilation', useDirector });
    }
    const others = ready.filter((c) => c !== main).sort((a, b) => score(b) - score(a)).slice(0, 8);
    s = await scriptStory(main, others);
    const B = others.find((c) => c.key === s.secondClipKey);
    beats = (s.beats || []).map((b) => {
      const clip = b.clip === 'B' && B ? B : main;
      const max = clip.isVideo ? clip.duration : E.imageSeconds;
      const start = Math.max(0, Math.min(Number(b.start) || 0, max - 0.5));
      return { clip, start, end: Math.min(max, Math.max(start + 0.5, Number(b.end) || max)), text: b.vo };
    });
  } else {
    const plan = pickCompilation(ready);
    if (!plan || plan.estimate < E.minEpisodeSeconds) {
      log(`not enough ready clips for a compilation (${plan ? Math.round(plan.estimate) : 0}s of ${E.minEpisodeSeconds}s minimum). Run find/analyze again later.`);
      return null;
    }
    s = await scriptCompilation(plan.clips);
    const [A, ...rest] = plan.clips;
    // Ensure Clip A transcript is loaded so loopCut snaps cleanly to a word boundary.
    if (A.analysis.hasSpeech && A.isVideo && A.hasAudio && !A.transcript) {
      try { A.transcript = await transcribe(A.file); } catch { /* optional */ }
    }
    const aIn = A.analysis.bestIn ?? 0;
    const aOut = A.isVideo ? (A.analysis.bestOut ?? A.duration) : E.imageSeconds;
    const loopCut = findCleanLoopCut(A, A.analysis.peak ?? (aIn + aOut) / 2, aIn, aOut);
    const openEnd = Math.min(aOut, loopCut + E.maxClipSeconds);
    const closeStart = Math.max(aIn, loopCut - 15);

    beats = [
      { clip: A, start: loopCut, end: openEnd, text: '' },
      ...rest.map((c, i) => ({ clip: c, ...window(c, Math.min(E.maxClipSeconds, 24)), text: s.bridgesOrdered[i] || '' })),
      { clip: A, start: closeStart, end: loopCut, text: '' },
    ];
  }

  const dir = path.join(EPISODES, `${day}-${slot}-${slug(s.title || mode)}`);
  fs.mkdirSync(dir, { recursive: true });
  log(`episode (${mode}): ${s.title}\n  ${dir}`);

  const voData = [];
  for (const [i, b] of beats.entries()) {
    b.vo = await voice(b.text, dir, i);
    if (b.vo) voData.push({ file: path.basename(b.vo.file), dur: b.vo.dur, text: b.vo.text, words: b.vo.words });
    if (b.clip.analysis.hasSpeech && b.clip.isVideo && b.clip.hasAudio && !b.clip.transcript) {
      try { b.clip.transcript = await transcribe(b.clip.file); } catch (e) { log(`  subtitles skipped: ${e.message.split('\n')[0]}`); }
    }
  }
  if (voData.length) writeJson(path.join(dir, 'vo-data.json'), voData);

  // Run AI Edit Director (with deterministic validation & fallback) to build edit-plan.json.
  const editPlan = await directEpisode({
    mode,
    beats,
    hookText: s.hookText,
    subscribeTexts: (s.subscribeTexts || config.render.defaultSubscribeTexts).slice(0, 2),
    useAi: useDirector && config.edit.directorEnabled !== false,
  });
  writeJson(path.join(dir, 'edit-plan.json'), editPlan);

  const { file, duration } = renderEpisode({
    dir,
    beats,
    hookText: editPlan.hookText,
    subscribeTexts: editPlan.subscribePopups.map((p) => p.text),
    plan: editPlan,
    mode,
  });

  const clips = [...new Set(beats.map((b) => b.clip))];
  const credits = clips.map((c) => `- ${c.uploader} on ${c.platformLabel}: ${c.webpage || c.url}`).join('\n');
  writeJson(path.join(dir, 'meta.json'), {
    title: s.title,
    description: `${s.description}\n\nClips (commentary & criticism, all rights to the original creators):\n${credits}`,
    tags: s.tags || [],
    mode,
    slot,
    publishAt: publishAt.toISOString(),
    duration: Number(duration.toFixed(2)),
    clips: clips.map((c) => c.key),
    script: beats.filter((b) => b.vo).map((b) => b.vo.text),
    hookText: editPlan.hookText,
    uploaded: false,
  });
  for (const c of clips) pool[c.key].status = 'used', pool[c.key].usedIn = path.basename(dir);
  for (const c of Object.values(pool)) delete c.transcript, delete c.platformLabel, delete c.key;
  savePool(pool);
  history.push({ dir: path.basename(dir), mode, slot, builtAt: new Date().toISOString() });
  writeJson(path.join(DATA, 'episodes.json'), history);
  log(`done: ${file} (${duration.toFixed(1)}s)`);
  return dir;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { slot: { type: 'string' }, mode: { type: 'string' }, 'no-direct': { type: 'boolean', default: false } } });
  await buildEpisode({ slot: values.slot, mode: values.mode, useDirector: !values['no-direct'] });
}
