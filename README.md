# Dumbest Internet Shorts

![Cartoon archaeologist unearthing glowing phone clips under the title Dumbest Internet Shorts](docs/hero.jpg)

A tiny local studio that finds dumb, funny, weird internet clips, watches them, writes deadpan commentary, voices it, and renders a looping vertical Short. You review every cut. Nothing uploads until you run `npm run approve`.

This is the open-source cleanup of a personal pipeline. Clone it, drop in your own keys, and make your own chaos.

**New here?** Follow the picture guide in [GUIDE.md](GUIDE.md).

## What you get

| Job | Tool | Cost |
| --- | --- | --- |
| Watch clips, write scripts, direct the edit, research the web | `claude`, then `codex`, then `gemini` | your existing subscription |
| Voiceover | ElevenLabs | monthly plan credits |
| Clip transcripts | Whisper inside `ffmpeg` | free, offline |
| Sound effects and a quiet music bed | synthesized in `assets/sfx/` | free, offline |
| Download | `yt-dlp` | free |
| Edit | `ffmpeg` | free |
| Post | YouTube Studio drag-and-drop, or optional YouTube API | free |

## Pipeline

![Pipeline: find, analyze, episode, review, then approve or reject](docs/pipeline.svg)

1. **Find** (`npm run find`) — `inbox.txt` links first, then web research, then YouTube search. Every URL is keyed by platform + post ID so repeats never sneak back in.
2. **Analyze** (`npm run analyze`) — download, contact sheets, local transcript, then a model reports what happens, the juiciest moment, baked-in captions, and whether the clip audio *is* the joke.
3. **Episode** (`npm run episode`) — compilation by default, story mode every 5th episode. The CLI writes the script, spends ElevenLabs credits on the voiceover, builds `edit-plan.json`, and renders `short.mp4`.
4. **Review** (`npm run review`) — lists pending episode folders, oldest first.
5. **Approve or reject** — `npm run approve -- episodes/YOUR-EPISODE-FOLDER` or `npm run reject -- episodes/YOUR-EPISODE-FOLDER`. If you omit the folder, both commands use the oldest pending episode. Reject deletes that folder and returns its clips to the pool.

Optional: `npm run rerender -- episodes/YOUR-EPISODE-FOLDER --replace` rebuilds `short.mp4` without spending ElevenLabs credits again. Approve always packages `short.mp4`, so replace the file before approving a new cut.

`npm run daily -- --slot midday|night` runs find → analyze → episode. On Windows, `npm run schedule` registers 10:00 and 20:00 local tasks.

## Quick start

![Setup steps: clone, npm run setup, fill .env and sign in to an AI CLI, then npm run doctor](docs/setup.svg)

You need Node.js 20+, `ffmpeg`/`ffprobe` with the whisper filter, `yt-dlp`, and at least one of Claude Code, Codex, or Gemini CLI.

```bash
git clone https://github.com/calvin-codes-gpt/dumbest-internet-shorts.git
cd dumbest-internet-shorts
npm run setup
```

Then:

1. Put `ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID` in `.env`.
2. Sign in to at least one AI CLI (`claude`, `codex`, or `gemini`).
3. Run `npm run doctor`. On a fresh clone, missing ElevenLabs keys show as `MISS` until you fill `.env`.
4. Paste a few links into `inbox.txt`.
5. `npm run find` → `npm run analyze` → `npm run episode`.
6. `npm run review`, watch `short.mp4`, then approve or reject that folder.

`npm run setup` copies `.env.example` → `.env`, `config.example.json` → `config.json`, and `inbox.example.txt` → `inbox.txt`, then downloads the Whisper model. Those local files stay gitignored.

## Configure

Edit `config.json`:

- `persona` — the host voice
- `ai.providers` — fallback order
- `schedule.slots` — publish times
- `render.facecam.enabled` — off by default
- `ytdlpCookiesBrowser` — `"firefox"` or `"edge"` if Instagram/Facebook needs a login

Facecam clips go in `assets/reactions/` (see that folder's README). Custom sounds go in `assets/sfx/custom/` or `assets/music/`.

## Layout

![Rendered Short layout: top progress bar, top-centre credit, short-lived hook, clip area, gold karaoke captions, optional facecam, like/subscribe pop-ups](docs/layout.svg)

The renderer burns this in. Vertical clips fill 9:16. Landscape clips sit in a framed card. Karaoke captions show the host voiceover, with the active word in gold. The source credit stays on. Facecam is optional and off by default. The AI writes two like/subscribe pop-ups; `render.defaultSubscribeTexts` is the fallback. Clip-speech subtitles and freeze-frame callouts appear only when the edit plan asks for them.

## Review

![Review lists pending folders. Approve copies short.mp4 and post.txt, or uploads if YouTube OAuth is set. Reject deletes the episode folder and returns clips to the pool.](docs/review.svg)

Nothing uploads until you run `npm run approve`. With YouTube OAuth set up, approve uploads directly; otherwise it copies `short.mp4` and `post.txt` into `ready-to-post/`. On Windows, approve also opens YouTube Studio.

## Safety and privacy

- Never commit `.env`, `config.json`, `inbox.txt`, downloaded clips, episodes, or facecam footage.
- Review commands only accept folders inside `episodes/`.
- See [SECURITY.md](SECURITY.md).

You are responsible for the clips you download and the commentary you publish. Credit original creators. Skip gore, tragedies, and anything you would not want on your own channel.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Missing ELEVENLABS_API_KEY` | Fill `.env`, then re-run |
| `Whisper model missing` | `npm run setup` |
| `ffmpeg` has no whisper filter | Install a full ffmpeg build |
| AI CLI "not logged in" | Sign in, or set `CLAUDE_CODE_OAUTH_TOKEN` for unattended runs |
| Instagram/Facebook download fails | Set `ytdlpCookiesBrowser` in `config.json` |
| `No episodes waiting for review` | Build one with `npm run episode` first |
| Approve used the wrong Short | Pass the folder: `npm run approve -- episodes/FOLDER` |
| Re-render did not change the approved file | Re-run with `--replace` so `short.mp4` is overwritten |

More detail lives in [GUIDE.md](GUIDE.md).

## License

MIT. See [LICENSE](LICENSE).
