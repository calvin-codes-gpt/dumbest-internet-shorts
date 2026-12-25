// One-time: prints a YT_REFRESH_TOKEN to paste into .env.
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { requireEnv } from './lib.mjs';

const clientId = requireEnv('YT_CLIENT_ID');
const clientSecret = requireEnv('YT_CLIENT_SECRET');
const redirect = 'http://127.0.0.1:53682/callback';
const state = crypto.randomBytes(16).toString('hex');
const url =
  'https://accounts.google.com/o/oauth2/v2/auth?' +
  new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirect,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
    access_type: 'offline',
    prompt: 'consent',
    state,
  });

function openBrowser(target) {
  if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', target], { detached: true, stdio: 'ignore' }).unref();
  else if (process.platform === 'darwin') spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
  else spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
}

const server = http.createServer(async (req, res) => {
  const incoming = new URL(req.url, redirect);
  if (incoming.pathname !== '/callback') {
    res.statusCode = 404;
    return res.end('Not found');
  }
  if (incoming.searchParams.get('state') !== state) {
    res.statusCode = 400;
    return res.end('Invalid OAuth state. Close this tab and run npm run auth again.');
  }
  const code = incoming.searchParams.get('code');
  if (!code) {
    res.statusCode = 400;
    return res.end('No code');
  }
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, grant_type: 'authorization_code' }),
  });
  const j = await r.json();
  res.end(j.refresh_token ? 'Done. Return to the terminal.' : 'Failed, see terminal.');
  if (j.refresh_token) console.log(`\nAdd to .env:\nYT_REFRESH_TOKEN=${j.refresh_token}`);
  else console.log('OAuth token exchange failed:', j.error || j.error_description || 'unknown error');
  server.close();
});
server.listen(53682, '127.0.0.1', () => {
  console.log(`Opening browser. If it doesn't open, visit:\n${url}`);
  openBrowser(url);
});
