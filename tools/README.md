# Local tools

`npm run setup` downloads the Whisper.cpp model `ggml-base.en.bin` into this folder.

The `.bin` file is gitignored on purpose: it is large, freely redistributable from Hugging Face, and not source code.

You still need these on your PATH:

- `ffmpeg` / `ffprobe` with the `whisper` filter (full builds from gyan.dev or BtbN include it)
- `yt-dlp`
