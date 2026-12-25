# Field guide

Welcome, internet archaeologist. This is the slow, friendly tour. The short version is in [README.md](README.md).

![Cartoon archaeologist unearthing glowing phone clips under the title Dumbest Internet Shorts](docs/hero.jpg)

## 1. Install the boring tools

You need these on your PATH:

- **Node.js 20+**
- **ffmpeg** and **ffprobe**, with the `whisper` filter (full builds from gyan.dev or BtbN include it)
- **yt-dlp**
- At least one of **Claude Code**, **Codex**, or **Gemini CLI**, signed in with your normal account

On Windows, a typical install looks like:

```powershell
winget install OpenJS.NodeJS.LTS
winget install Gyan.FFmpeg
winget install yt-dlp.yt-dlp
```

Then clone and set up:

```bash
git clone https://github.com/calvin-codes-gpt/dumbest-internet-shorts.git
cd dumbest-internet-shorts
npm run setup
```

![Setup steps: clone, npm run setup, fill .env and sign in to an AI CLI, then npm run doctor](docs/setup.svg)

`npm run setup` will:

- copy the example `.env`, `config.json`, and `inbox.txt`
- create `data/`, `episodes/`, `ready-to-post/`, and reaction folders
- download `tools/ggml-base.en.bin` (about 148 MB) and check its SHA-256

## 2. Put your secrets in `.env`

Open `.env` and fill:

```
ELEVENLABS_API_KEY=...
ELEVENLABS_VOICE_ID=...
```

The ElevenLabs key comes with your plan and spends monthly credits. The voice ID is under Voices → your clone.

Optional:

- `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, if you want unattended scheduled runs
- YouTube OAuth fields, only if you want `npm run auth` and automatic upload on approve

`.env` is gitignored. Keep it that way.

Then run `npm run doctor`. It prints `OK` or `MISS` for Node, ffmpeg, yt-dlp, Whisper, config, `.env`, and your AI CLI. It never prints secret values. If the ElevenLabs keys still show `MISS` after you filled `.env`, recheck that file.

## 3. Tune the show in `config.json`

The defaults are already usable. The fun knobs:

- `persona` — change the host's attitude
- `find.youtubeQueries` — what the YouTube search hunts for
- `edit.targetSeconds` — how long a compilation should feel
- `render.facecam.enabled` — turn on only after you add reaction clips
- `schedule.timeZone` and slot times — when a finished Short should go live

`config.json` is local. The repo ships `config.example.json`.

## 4. Feed it links

Paste one URL per line into `inbox.txt`:

```
https://www.youtube.com/watch?v=VIDEO_ID | why this is funny
```

Inbox links always go first. You can also let the finder research the web and search YouTube.

If you use Grok for live X search, the prompt is in `grok-prompt.txt`. Paste the links it returns into `inbox.txt`.

## 5. Make a Short

![Pipeline: find, analyze, episode, review, then approve or reject](docs/pipeline.svg)

```bash
npm run find
npm run analyze
npm run episode
```

What happens under the hood:

1. **Find** stores candidates in `data/pool.json`.
2. **Analyze** downloads each clip, builds frame sheets, transcribes speech, and asks the model what actually happens.
3. **Episode** writes the script, spends ElevenLabs credits on the voiceover, builds an edit plan, and renders `short.mp4`.

Compilation mode opens mid-clip, plays the rest, then returns to the start so the Short loops. Story mode (every 5th episode by default) stays with one or two linked clips.

If the AI director is rate-limited, a deterministic edit plan still renders.

## 6. Watch the cut

Run `npm run review` and open the folder it lists. You should see:

- `short.mp4` — the video approve will use
- `captions.ass` — burned-in captions
- `edit-plan.json` — the cut list
- `meta.json` — title, description, tags, schedule time

![Rendered Short layout: top progress bar, top-centre credit, short-lived hook, clip area, gold karaoke captions, optional facecam, like/subscribe pop-ups](docs/layout.svg)

The renderer burns in the progress bar, credit, hook, and captions. The AI writes two like/subscribe pop-ups; `render.defaultSubscribeTexts` is the fallback. Facecam stays off unless you enable it.

Want another pass without paying for voice again?

```bash
npm run rerender -- episodes/YOUR-EPISODE-FOLDER --replace
```

`--replace` overwrites `short.mp4`. Without it, rerender writes `short-v2.mp4`, and approve still packages the original `short.mp4`. Add `--direct` to refresh the AI edit plan.

## 7. Approve or reject

![Review lists pending folders. Approve copies short.mp4 and post.txt, or uploads if YouTube OAuth is set. Reject deletes the episode folder and returns clips to the pool.](docs/review.svg)

```bash
npm run review
npm run approve -- episodes/YOUR-EPISODE-FOLDER
npm run reject -- episodes/YOUR-EPISODE-FOLDER
```

- If you omit the folder, approve and reject use the **oldest** pending episode.
- **Approve** copies `short.mp4` and `post.txt` into `ready-to-post/`. With YouTube OAuth set up, approve uploads directly instead.
- **Reject** deletes the episode folder and returns its clips to the pool.

Nothing uploads until you run `npm run approve`. On Windows, the copy-and-paste path also opens YouTube Studio.

## 8. Optional extras

### Facecam

Record short reaction clips as described in `assets/reactions/README.md`, then set `"enabled": true` under `render.facecam`. If you use an AI face clone, also set `"containsSyntheticMedia": true`.

### Daily schedule (Windows)

```bash
npm run schedule
npm run unschedule
```

This registers two Task Scheduler jobs. Logs go to `data/logs/daily.log`.

### Custom sounds

Drop `whoosh.wav`, `boom.mp3`, and friends into `assets/sfx/custom/`. Drop a music file into `assets/music/` to replace the built-in bed.

## Troubleshooting

**`npm run doctor` says MISS for ffmpeg whisper**  
Your ffmpeg build is too slim. Install a full build and confirm with `ffmpeg -filters`.

**Analyze stops with "No AI provider worked"**  
Sign in to Claude, Codex, or Gemini. The pipeline tries them in `config.ai.providers` order.

**Voiceover fails**  
Check `.env`. Voice IDs should be the short ID from ElevenLabs, not a URL.

**A download fails**  
Update `yt-dlp`. For login-walled Instagram or Facebook posts, set `"ytdlpCookiesBrowser": "firefox"` (or `"edge"`).

**The Short looks cropped wrong**  
That is usually a landscape clip inside a fake vertical frame. The renderer tries to detect black bars and blurred sidebars. Re-render after analyze if the source file changed.

**You rejected a Short and want the clips back**  
Reject already returns them to the pool as `ready`. The episode folder itself is deleted.

## What stays off GitHub

These stay on your machine:

- `.env`
- `config.json`
- `inbox.txt`
- `data/`
- `episodes/`
- `ready-to-post/`
- `tools/*.bin`
- facecam videos in `assets/reactions/`

If a file feels personal, it probably belongs in that list.
