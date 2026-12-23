const path = require('path');
const express = require('express');
const { createSnapshotHub, isRoomId, DEFAULT_ROOM, MAX_IMAGE_BYTES } = require('./snapshots');

function createMelApp(options)
{
  const opts = options || {};
  const serveStatic = opts.serveStatic !== false;
  const publicDir = opts.publicDir || path.join(__dirname, '..', 'public');
  const hub = opts.hub || createSnapshotHub();

  const app = express();
  app.disable('x-powered-by');

  if (serveStatic)
  {
    app.use(express.static(publicDir, {
      extensions: ['html'],
      setHeaders(res)
      {
        res.setHeader('Cache-Control', 'no-cache');
      }
    }));
    app.use('/lib', express.static(path.join(__dirname)));
  }

  function sendJson(res, status, body)
  {
    res.status(status).set('Cache-Control', 'no-store').json(body);
  }

  function health(_req, res)
  {
    sendJson(res, 200, { ok: true });
  }

  app.get('/health', health);
  app.get('/api/health', health);

  function sendSse(client, payload)
  {
    if (!client.res || client.res.writableEnded)
    {
      return;
    }
    try
    {
      client.res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }
    catch (_err)
    {
    }
  }

  function broadcastSnapshotEvent(roomId, event)
  {
    for (const client of hub.listListeners(roomId))
    {
      sendSse(client, event);
    }
  }

  function parseRoom(req)
  {
    return hub.normalizeRoomId(req.query.room || DEFAULT_ROOM);
  }

  function detectMime(req, buffer)
  {
    const header = String(req.headers['content-type'] || '').toLowerCase();
    if (header.includes('image/webp'))
    {
      return 'image/webp';
    }
    if (header.includes('image/png'))
    {
      return 'image/png';
    }
    if (Buffer.isBuffer(buffer) && buffer.length >= 12)
    {
      if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)
      {
        return 'image/png';
      }
      if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP')
      {
        return 'image/webp';
      }
    }
    return 'image/png';
  }

  const rawParser = express.raw({
    type: () => true,
    limit: MAX_IMAGE_BYTES
  });

  function handlePutSnapshot(req, res)
  {
    const roomId = parseRoom(req);
    if (!roomId)
    {
      sendJson(res, 400, { error: 'bad_request' });
      return;
    }
    const senderId = String(req.headers['x-client-id'] || '').slice(0, 64);
    const empty = String(req.headers['x-empty'] || '') === '1';
    const width = Number(req.headers['x-board-width'] || 0);
    const height = Number(req.headers['x-board-height'] || 0);
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = hub.putSnapshot(roomId, {
      senderId,
      empty,
      width,
      height,
      buffer: empty ? null : buffer,
      mimeType: detectMime(req, buffer)
    });
    if (result.error)
    {
      const status = result.error === 'too_large' ? 413
        : result.error === 'room_unavailable' ? 503
          : 400;
      sendJson(res, status, { error: result.error });
      return;
    }
    broadcastSnapshotEvent(roomId, result.event);
    sendJson(res, 200, {
      ok: true,
      version: result.version,
      senderId: result.event && result.event.senderId
    });
  }

  app.put('/api/snapshot', rawParser, handlePutSnapshot);
  app.post('/api/snapshot', rawParser, handlePutSnapshot);

  app.get('/api/snapshot/meta', (req, res) =>
  {
    const roomId = parseRoom(req);
    if (!roomId)
    {
      sendJson(res, 400, { error: 'bad_request' });
      return;
    }
    const meta = hub.getMeta(roomId);
    sendJson(res, 200, meta);
  });

  app.get('/api/snapshot/image', (req, res) =>
  {
    const roomId = parseRoom(req);
    if (!roomId)
    {
      sendJson(res, 400, { error: 'bad_request' });
      return;
    }
    const image = hub.getImage(roomId);
    if (!image)
    {
      sendJson(res, 400, { error: 'bad_request' });
      return;
    }
    res.set('Cache-Control', 'no-store');
    res.set('X-Snapshot-Version', String(image.version));
    if (image.empty || !image.buffer)
    {
      res.status(204).end();
      return;
    }
    res.set('Content-Type', image.mimeType || 'image/png');
    res.status(200).send(image.buffer);
  });

  app.get('/api/stream', (req, res) =>
  {
    const roomId = parseRoom(req);
    const clientId = String(req.query.client || req.query.clientId || '').slice(0, 64);
    if (!roomId || !clientId)
    {
      sendJson(res, 400, { error: 'bad_request' });
      return;
    }
    const client = { id: clientId, res, touchedAt: Date.now() };
    const meta = hub.subscribe(roomId, client);
    if (!meta)
    {
      sendJson(res, 400, { error: 'bad_request' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('\n');
    sendSse(client, { type: 'hello', room: roomId, client: clientId });
    sendSse(client, Object.assign({ type: 'snapshot-meta' }, meta));

    const heartbeat = setInterval(() =>
    {
      if (!res.writableEnded)
      {
        res.write(': ping\n\n');
      }
    }, 15000);

    req.on('close', () =>
    {
      clearInterval(heartbeat);
      hub.unsubscribe(roomId, client);
    });
  });

  app.use((req, res, next) =>
  {
    if (req.path.startsWith('/api/'))
    {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    next();
  });

  return { app, hub, isRoomId };
}

module.exports = { createMelApp };
