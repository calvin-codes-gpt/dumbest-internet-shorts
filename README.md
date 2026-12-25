# Dumbest Internet Shorts

![Dumbest Internet Shorts banner](docs/hero.jpg)

A tiny local studio that finds dumb, funny, weird internet clips, watches them, writes deadpan commentary, voices it, and renders a looping vertical Short. You review every cut. Nothing posts until you say so.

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

![How a Short gets made](docs/pipeline.jpg)

1. **Find** (`npm run find`) — `inbox.txt` links first, then web research, then YouTube search. Every URL is keyed by platform + post ID so repeats never sneak back in.
2. **Analyze** (`npm run analyze`) — download, contact sheets, local transcript, then a model reports what happens, the juiciest moment, baked-in captions, and whether the clip audio *is* the joke.
3. **Episode** (`npm run episode`) — compilation by default, story mode every 5th episode. An edit director writes `edit-plan.json`, then the renderer builds a looping Short up to about 3 minutes.
4. **Re-render** (`npm run rerender -- <episodeDir>`) — iterate on the cut without spending ElevenLabs credits again.
5. **Review** (`npm run review` / `approve` / `reject`) — approve copies `short.mp4` + `post.txt` into `ready-to-post/`. Reject returns clips to the pool.

`npm run daily -- --slot midday|night` runs find → analyze → episode. On Windows, `npm run schedule` registers 10:00 and 20:00 local tasks.

## Quick start

![Clone, setup, doctor, go](docs/setup.jpg)

You need Node.js 20+, `ffmpeg`/`ffprobe` with the whisper filter, `yt-dlp`, and at least one of Claude Code, Codex, or Gemini CLI.

```bash
git clone https://github.com/calvin-codes-gpt/dumbest-internet-shorts.git
cd dumbest-internet-shorts
npm run setup
```

Then:

1. Put `ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID` in `.env`.
2. Sign in to at least one AI CLI (`claude`, `codex`, or `gemini`).
3. Run `npm run doctor`.
4. Paste a few links into `inbox.txt`.
5. `npm run find` → `npm run analyze` → `npm run episode`.
6. Watch `episodes/.../short.mp4`, then `npm run approve` or `npm run reject`.

`npm run setup` copies `.env.example` → `.env`, `config.example.json` → `config.json`, and `inbox.example.txt` → `inbox.txt`. Those local files stay gitignored.

## Configure

Edit `config.json`:

- `persona` — the host voice
- `ai.providers` — fallback order
- `schedule.slots` — publish times
- `render.facecam.enabled` — off by default
- `ytdlpCookiesBrowser` — `"firefox"` or `"edge"` if Instagram/Facebook needs a login

Facecam clips go in `assets/reactions/` (see that folder's README). Custom sounds go in `assets/sfx/custom/` or `assets/music/`.

## Layout

![Anatomy of a Short](docs/layout.jpg)

Vertical clips fill 9:16. Landscape clips sit in a framed card. Karaoke captions, a top progress bar, source credits, and an optional circular facecam are burned in at render time.

## Review

![Review, approve, reject](docs/review.jpg)

Nothing uploads unless you approve it, or unless you added YouTube OAuth credentials yourself (`npm run auth`).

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

More detail lives in [GUIDE.md](GUIDE.md).

## License

MIT. See [LICENSE](LICENSE).
