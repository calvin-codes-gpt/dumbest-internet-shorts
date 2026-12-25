# Security

This project runs locally and talks to tools you already signed into. Treat it like a personal studio, not a public web app.

## Secrets

- Keep API keys, OAuth tokens, and voice IDs in `.env`. That file is gitignored.
- Never paste `.env` into issues, screenshots, or pull requests.
- `config.json` and `inbox.txt` stay on your machine. The repo ships `*.example` templates instead.

## What this code will not do

- It will not upload a Short unless you approve it, or unless you added YouTube OAuth credentials yourself.
- Review commands only accept episode folders inside `episodes/`.

## Reporting

If you find a vulnerability, open a GitHub issue with a clear description and no secret values.
