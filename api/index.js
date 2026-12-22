const path = require('path');
const { createMelApp } = require('../lib/create-app');

// Published host entry: one function owns API state (upload + SSE + meta).
// HTML/CSS/JS are served from public/ (vercel.json outputDirectory).
const publicDir = path.join(__dirname, '..', 'public');
const { app, hub, isRoomId } = createMelApp({
  serveStatic: true,
  publicDir
});

function restoreUrl(req)
{
  const headers = req.headers || {};
  const current = String(req.url || '/');
  let parsed;
  try
  {
    parsed = new URL(current, 'http://mel.local');
  }
  catch (_err)
  {
    parsed = new URL('/', 'http://mel.local');
  }

  const melPath = parsed.searchParams.get('__mel');
  if (melPath)
  {
    parsed.searchParams.delete('__mel');
    const suffix = parsed.searchParams.toString();
    req.url = melPath + (suffix ? (melPath.includes('?') ? '&' : '?') + suffix : '');
    return;
  }

  const candidates = [
    headers['x-forwarded-uri'],
    headers['x-invoke-path'],
    headers['x-vercel-forwarded-path'],
    headers['x-matched-path'],
    req.originalUrl,
    current
  ];
  for (const raw of candidates)
  {
    if (typeof raw !== 'string' || !raw)
    {
      continue;
    }
    let nextUrl = raw;
    try
    {
      if (raw.startsWith('http://') || raw.startsWith('https://'))
      {
        const u = new URL(raw);
        nextUrl = u.pathname + u.search;
      }
    }
    catch (_err)
    {
      continue;
    }
    if (nextUrl === '/health' || nextUrl.startsWith('/health?')
      || nextUrl.startsWith('/api/') || nextUrl === '/api' || nextUrl.startsWith('/api?'))
    {
      req.url = nextUrl;
      return;
    }
  }
}

function handler(req, res)
{
  restoreUrl(req);
  return app(req, res);
}

module.exports = handler;
module.exports.app = app;
module.exports.hub = hub;
module.exports.isRoomId = isRoomId;
