const COLORS = new Set(['#f5f5f0', '#ffe066', '#66d9ff', '#ff7aa2']);
const WIDTHS = new Set([2.4, 4.6, 8.2]);
const ROOM_ID_RE = /^[a-z0-9]{4,12}$/;
const MAX_ROOMS = 200;
const MAX_STROKES = 4000;
const MAX_POINTS = 2500;
const MAX_CLIENTS = 24;
const ROOM_IDLE_MS = 6 * 60 * 60 * 1000;
const MAX_ABS = 1e6;

function isRoomId(value)
{
  return typeof value === 'string' && ROOM_ID_RE.test(value);
}

function isFiniteNumber(value)
{
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_ABS;
}

function sanitizePoint(point)
{
  if (!point || !isFiniteNumber(point.x) || !isFiniteNumber(point.y))
  {
    return null;
  }
  return {
    x: Math.round(point.x * 100) / 100,
    y: Math.round(point.y * 100) / 100
  };
}

function sanitizeStroke(stroke)
{
  if (!stroke || typeof stroke.id !== 'string' || stroke.id.length < 1 || stroke.id.length > 64)
  {
    return null;
  }
  if (!COLORS.has(stroke.color) || !WIDTHS.has(stroke.width))
  {
    return null;
  }
  if (!Array.isArray(stroke.points) || stroke.points.length < 1 || stroke.points.length > MAX_POINTS)
  {
    return null;
  }
  const points = [];
  for (const point of stroke.points)
  {
    const clean = sanitizePoint(point);
    if (!clean)
    {
      return null;
    }
    points.push(clean);
  }
  return {
    id: stroke.id,
    color: stroke.color,
    width: stroke.width,
    type: 'chalk',
    points
  };
}

function sanitizeViewport(view)
{
  if (!view || !isFiniteNumber(view.cx) || !isFiniteNumber(view.cy) || !isFiniteNumber(view.scale))
  {
    return null;
  }
  const scale = Math.min(6, Math.max(0.25, view.scale));
  return {
    cx: view.cx,
    cy: view.cy,
    scale
  };
}

function createRoomHub()
{
  const rooms = new Map();

  function touch(room)
  {
    room.updatedAt = Date.now();
  }

  function getRoom(roomId)
  {
    if (!isRoomId(roomId))
    {
      return null;
    }
    let room = rooms.get(roomId);
    if (!room)
    {
      if (rooms.size >= MAX_ROOMS)
      {
        prune();
      }
      if (rooms.size >= MAX_ROOMS)
      {
        return null;
      }
      room = {
        id: roomId,
        strokes: [],
        live: new Map(),
        undo: [],
        redo: [],
        viewport: null,
        clients: new Set(),
        updatedAt: Date.now()
      };
      rooms.set(roomId, room);
    }
    touch(room);
    return room;
  }

  function snapshot(room)
  {
    return {
      type: 'snapshot',
      strokes: room.strokes,
      live: Array.from(room.live.values()),
      viewport: room.viewport,
      canUndo: room.undo.length > 0,
      canRedo: room.redo.length > 0
    };
  }

  function prune()
  {
    const now = Date.now();
    for (const [id, room] of rooms)
    {
      if (room.clients.size === 0 && now - room.updatedAt > ROOM_IDLE_MS)
      {
        rooms.delete(id);
      }
    }
  }

  function pushUndo(room, op)
  {
    room.undo.push(op);
    if (room.undo.length > 200)
    {
      room.undo.shift();
    }
    room.redo = [];
  }

  function applyUndo(room)
  {
    const op = room.undo.pop();
    if (!op)
    {
      return null;
    }
    if (op.type === 'add')
    {
      room.strokes = room.strokes.filter((stroke) => stroke.id !== op.stroke.id);
    }
    else if (op.type === 'erase' || op.type === 'clear')
    {
      room.strokes = op.strokes.concat(room.strokes);
    }
    room.redo.push(op);
    return { type: 'history', strokes: room.strokes, canUndo: room.undo.length > 0, canRedo: room.redo.length > 0 };
  }

  function applyRedo(room)
  {
    const op = room.redo.pop();
    if (!op)
    {
      return null;
    }
    if (op.type === 'add')
    {
      room.strokes.push(op.stroke);
    }
    else if (op.type === 'erase')
    {
      const ids = new Set(op.removed.map((stroke) => stroke.id));
      room.strokes = room.strokes.filter((stroke) => !ids.has(stroke.id));
    }
    else if (op.type === 'clear')
    {
      room.strokes = [];
    }
    room.undo.push(op);
    return { type: 'history', strokes: room.strokes, canUndo: room.undo.length > 0, canRedo: room.redo.length > 0 };
  }

  function handle(room, client, message)
  {
    if (!message || typeof message.type !== 'string')
    {
      return [];
    }

    const editor = client.role !== 'viewer';
    const out = [];

    if (message.type === 'viewport' && editor)
    {
      const viewport = sanitizeViewport(message.viewport);
      if (viewport)
      {
        room.viewport = viewport;
        out.push({ type: 'viewport', viewport, except: client.id });
      }
      return out;
    }

    if (!editor)
    {
      return out;
    }

    if (message.type === 'live')
    {
      const stroke = sanitizeStroke(message.stroke);
      if (!stroke || room.strokes.length >= MAX_STROKES)
      {
        return out;
      }
      room.live.set(stroke.id, stroke);
      out.push({ type: 'live', stroke, except: client.id });
      return out;
    }

    if (message.type === 'stroke')
    {
      const stroke = sanitizeStroke(message.stroke);
      if (!stroke)
      {
        return out;
      }
      room.live.delete(stroke.id);
      if (room.strokes.some((item) => item.id === stroke.id))
      {
        return out;
      }
      if (room.strokes.length >= MAX_STROKES)
      {
        return out;
      }
      room.strokes.push(stroke);
      pushUndo(room, { type: 'add', stroke });
      out.push({ type: 'live-end', id: stroke.id, except: client.id });
      out.push({ type: 'stroke', stroke, canUndo: true, canRedo: false, except: client.id });
      return out;
    }

    if (message.type === 'cancel-live')
    {
      if (typeof message.id === 'string')
      {
        room.live.delete(message.id);
        out.push({ type: 'live-end', id: message.id, except: client.id });
      }
      return out;
    }

    if (message.type === 'erase')
    {
      if (!Array.isArray(message.ids) || message.ids.length < 1 || message.ids.length > 400)
      {
        return out;
      }
      const ids = new Set(message.ids.filter((id) => typeof id === 'string'));
      const removed = room.strokes.filter((stroke) => ids.has(stroke.id));
      if (removed.length === 0)
      {
        return out;
      }
      room.strokes = room.strokes.filter((stroke) => !ids.has(stroke.id));
      pushUndo(room, { type: 'erase', removed, strokes: removed });
      out.push({
        type: 'erase',
        ids: removed.map((stroke) => stroke.id),
        canUndo: true,
        canRedo: false,
        except: client.id
      });
      return out;
    }

    if (message.type === 'undo')
    {
      const event = applyUndo(room);
      if (event)
      {
        out.push(event);
      }
      return out;
    }

    if (message.type === 'redo')
    {
      const event = applyRedo(room);
      if (event)
      {
        out.push(event);
      }
      return out;
    }

    if (message.type === 'clear')
    {
      if (room.strokes.length === 0)
      {
        return out;
      }
      const previous = room.strokes.slice();
      room.strokes = [];
      room.live.clear();
      pushUndo(room, { type: 'clear', strokes: previous });
      out.push({ type: 'history', strokes: [], canUndo: true, canRedo: false });
      return out;
    }

    return out;
  }

  function join(roomId, client)
  {
    const room = getRoom(roomId);
    if (!room)
    {
      return null;
    }
    if (room.clients.size >= MAX_CLIENTS)
    {
      return null;
    }
    room.clients.add(client);
    touch(room);
    return room;
  }

  function leave(room, client)
  {
    if (!room)
    {
      return;
    }
    room.clients.delete(client);
    touch(room);
  }

  setInterval(prune, 10 * 60 * 1000).unref();

  return {
    isRoomId,
    getRoom,
    join,
    leave,
    snapshot,
    handle,
    rooms
  };
}

module.exports = {
  COLORS,
  WIDTHS,
  isRoomId,
  sanitizeStroke,
  sanitizeViewport,
  createRoomHub
};
