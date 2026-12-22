const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const { createRoomHub, isRoomId } = require('./lib/rooms');

const PORT = Number(process.env.PORT) || 3847;
const MAX_MESSAGE_BYTES = 256 * 1024;

const app = express();
const hub = createRoomHub();
const sseClients = new Map();

app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  setHeaders(res)
  {
    res.setHeader('Cache-Control', 'no-cache');
  }
}));
app.use('/lib', express.static(path.join(__dirname, 'lib')));

app.get('/health', (_req, res) =>
{
  res.json({ ok: true });
});

function sendSse(client, payload)
{
  if (!client.res || client.res.writableEnded)
  {
    return;
  }
  client.res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function broadcast(room, events)
{
  for (const event of events)
  {
    const skip = event.except;
    const only = event.only;
    const payload = { ...event };
    delete payload.except;
    delete payload.only;
    for (const client of room.clients)
    {
      if (skip && client.id === skip)
      {
        continue;
      }
      if (only && client.id !== only)
      {
        continue;
      }
      if (client.kind === 'ws' && client.socket.readyState === 1)
      {
        try
        {
          client.socket.send(JSON.stringify(payload));
        }
        catch (_err)
        {
        }
      }
      else if (client.kind === 'sse')
      {
        sendSse(client, payload);
      }
    }
  }
}

function isPriorityMessage(message)
{
  if (!message || typeof message.type !== 'string')
  {
    return false;
  }
  return message.type === 'hello'
    || message.type === 'stroke'
    || message.type === 'erase'
    || message.type === 'undo'
    || message.type === 'redo'
    || message.type === 'clear'
    || message.type === 'cancel-live'
    || message.type === 'resync';
}

function isDurableMessage(message)
{
  if (!message || typeof message.type !== 'string')
  {
    return false;
  }
  // Never silently drop commits or hello — lost strokes disappear after reload.
  // Resync is rate-limited separately so snapshot floods cannot bypass budgets.
  return message.type === 'hello'
    || message.type === 'stroke'
    || message.type === 'cancel-live';
}

const httpRate = new Map();

function allowHttpClient(clientId)
{
  const now = Date.now();
  let entry = httpRate.get(clientId);
  if (!entry || now - entry.at > 1000)
  {
    entry = { at: now, count: 0 };
    httpRate.set(clientId, entry);
  }
  entry.count += 1;
  return entry.count <= 120;
}

app.get('/api/stream', (req, res) =>
{
  const roomId = String(req.query.room || '');
  const role = req.query.view === '1' ? 'viewer' : 'editor';
  // Accept both `client` and `clientId` (diagnostics / older probes).
  const clientId = String(req.query.client || req.query.clientId || '').slice(0, 64);
  if (!isRoomId(roomId) || !clientId)
  {
    res.status(400).json({ error: 'bad_request' });
    return;
  }

  const client = { id: clientId, role, kind: 'sse', res };
  const room = hub.join(roomId, client);
  if (!room)
  {
    res.status(503).json({ error: 'room_unavailable' });
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('\n');
  sendSse(client, hub.snapshot(room));
  sseClients.set(clientId, { client, room });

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
    const ended = hub.leave(room, client) || [];
    sseClients.delete(clientId);
    if (ended.length)
    {
      broadcast(room, ended);
    }
  });
});

app.post('/api/message', (req, res) =>
{
  const roomId = String(req.body && req.body.room || '');
  const clientId = String(req.body && (req.body.client || req.body.clientId) || '').slice(0, 64);
  const message = req.body && req.body.message;
  const entry = sseClients.get(clientId);
  if (!isRoomId(roomId) || !entry || entry.room.id !== roomId)
  {
    res.status(400).json({ error: 'bad_request' });
    return;
  }
  if (!allowHttpClient(clientId) && !(message && (message.type === 'stroke' || message.type === 'hello' || message.type === 'cancel-live')))
  {
    res.status(429).json({ error: 'rate_limited' });
    return;
  }
  const events = hub.handle(entry.room, entry.client, message);
  broadcast(entry.room, events);
  res.json({ ok: true });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_MESSAGE_BYTES });

wss.on('connection', (socket) =>
{
  const client = {
    id: null,
    role: 'editor',
    kind: 'ws',
    socket,
    room: null,
    lastAt: Date.now(),
    count: 0,
    priorityCount: 0
  };

  socket.on('message', (raw) =>
  {
    let message;
    try
    {
      message = JSON.parse(String(raw));
    }
    catch (_err)
    {
      return;
    }

    const priority = isPriorityMessage(message);
    const durable = isDurableMessage(message);
    const now = Date.now();
    if (now - client.lastAt > 1000)
    {
      client.lastAt = now;
      client.count = 0;
      client.priorityCount = 0;
    }
    if (priority)
    {
      client.priorityCount = (client.priorityCount || 0) + 1;
      // Rate-limit undo/erase/clear floods, but never drop stroke commits.
      if (!durable && client.priorityCount > 48)
      {
        return;
      }
    }
    else
    {
      client.count += 1;
      if (client.count > 72)
      {
        return;
      }
    }

    if (!client.room)
    {
      if (!message || message.type !== 'hello' || !isRoomId(message.room))
      {
        socket.close();
        return;
      }
      const clientId = typeof message.client === 'string' ? message.client.slice(0, 64) : '';
      if (!clientId)
      {
        socket.close();
        return;
      }
      client.id = clientId;
      client.role = message.view ? 'viewer' : 'editor';
      const room = hub.join(message.room, client);
      if (!room)
      {
        socket.send(JSON.stringify({ type: 'error', error: 'room_unavailable' }));
        socket.close();
        return;
      }
      client.room = room;
      socket.send(JSON.stringify(hub.snapshot(room)));
      return;
    }

    const events = hub.handle(client.room, client, message);
    broadcast(client.room, events);
  });

  socket.on('error', () =>
  {
  });

  socket.on('close', () =>
  {
    if (client.room)
    {
      const ended = hub.leave(client.room, client) || [];
      if (ended.length)
      {
        broadcast(client.room, ended);
      }
    }
  });
});

server.listen(PORT, '0.0.0.0', () =>
{
  console.log(`Mel chalkboard listening on http://127.0.0.1:${PORT}`);
});
