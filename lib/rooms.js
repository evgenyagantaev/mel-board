const COLORS = new Set(['#f5f5f0', '#ffe066', '#66d9ff', '#ff7aa2']);
const WIDTHS = new Set([2.4, 4.6, 8.2]);
const ROOM_ID_RE = /^[a-z0-9]{4,12}$/;
const MAX_ROOMS = 200;
const MAX_STROKES = 4000;
const MAX_POINTS = 2500;
const MAX_ROOM_POINTS = 180000;
const MAX_UNDO = 40;
const MAX_UNDO_POINTS = 60000;
const MAX_CLIENTS = 24;
const ROOM_IDLE_MS = 6 * 60 * 60 * 1000;
const EMPTY_ROOM_IDLE_MS = 15 * 60 * 1000;
const RESERVED_ROOM = 'main';
const RESYNC_MIN_MS = 2000;
const STROKE_REPLAY_PER_SEC = 12;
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

function sanitizeWidth(width)
{
  if (typeof width !== 'number' || !Number.isFinite(width))
  {
    return null;
  }
  for (const allowed of WIDTHS)
  {
    if (Math.abs(allowed - width) < 1e-6)
    {
      return allowed;
    }
  }
  return null;
}

function subsamplePoints(points, maxPoints)
{
  if (points.length <= maxPoints)
  {
    return points;
  }
  if (maxPoints < 2)
  {
    return points.slice(0, 1);
  }
  const out = [];
  const last = points.length - 1;
  for (let i = 0; i < maxPoints; i++)
  {
    const idx = Math.round((i * last) / (maxPoints - 1));
    out.push(points[idx]);
  }
  return out;
}

function sanitizeStroke(stroke)
{
  if (!stroke || typeof stroke.id !== 'string' || stroke.id.length < 1 || stroke.id.length > 64)
  {
    return null;
  }
  const width = sanitizeWidth(stroke.width);
  if (!COLORS.has(stroke.color) || width == null)
  {
    return null;
  }
  if (!Array.isArray(stroke.points) || stroke.points.length < 1)
  {
    return null;
  }
  const source = stroke.points.length > MAX_POINTS
    ? subsamplePoints(stroke.points, MAX_POINTS)
    : stroke.points;
  const points = [];
  for (const point of source)
  {
    const clean = sanitizePoint(point);
    if (!clean)
    {
      return null;
    }
    points.push(clean);
  }
  const out = {
    id: stroke.id,
    color: stroke.color,
    width,
    type: 'chalk',
    points
  };
  if (typeof stroke.seq === 'number' && Number.isFinite(stroke.seq) && stroke.seq >= 0 && stroke.seq <= 1e15)
  {
    out.seq = Math.floor(stroke.seq);
  }
  return out;
}

function compareStrokeOrder(a, b)
{
  const aSeq = typeof a.seq === 'number' ? a.seq : 0;
  const bSeq = typeof b.seq === 'number' ? b.seq : 0;
  if (aSeq !== bSeq)
  {
    return aSeq - bSeq;
  }
  return String(a.id).localeCompare(String(b.id));
}

function insertStrokeOrdered(strokes, stroke)
{
  if (strokes.some((item) => item.id === stroke.id))
  {
    return false;
  }
  strokes.push(stroke);
  strokes.sort(compareStrokeOrder);
  return true;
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

function countRoomPoints(room)
{
  let total = 0;
  for (const stroke of room.strokes)
  {
    total += stroke.points.length;
  }
  for (const stroke of room.live.values())
  {
    total += stroke.points.length;
  }
  return total;
}

function createRoomHub()
{
  const rooms = new Map();

  function touch(room)
  {
    room.updatedAt = Date.now();
  }

  function prune(forceEmpty)
  {
    const now = Date.now();
    for (const [id, room] of rooms)
    {
      if (room.clients.size > 0)
      {
        continue;
      }
      if (forceEmpty)
      {
        if (id !== RESERVED_ROOM || rooms.size >= MAX_ROOMS)
        {
          rooms.delete(id);
        }
        continue;
      }
      const idleLimit = id === RESERVED_ROOM ? ROOM_IDLE_MS : EMPTY_ROOM_IDLE_MS;
      if (now - room.updatedAt >= idleLimit)
      {
        rooms.delete(id);
      }
    }
  }

  function makeRoom(roomId)
  {
    return {
      id: roomId,
      strokes: [],
      live: new Map(),
      liveOwners: new Map(),
      undo: [],
      redo: [],
      viewport: null,
      clients: new Set(),
      rev: 0,
      replayWindow: { at: 0, count: 0 },
      updatedAt: Date.now()
    };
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
        prune(false);
      }
      if (rooms.size >= MAX_ROOMS)
      {
        prune(true);
      }
      if (rooms.size >= MAX_ROOMS && roomId === RESERVED_ROOM)
      {
        // Prefer keeping the default board available: drop one empty guest room.
        for (const [id, candidate] of rooms)
        {
          if (id !== RESERVED_ROOM && candidate.clients.size === 0)
          {
            rooms.delete(id);
            break;
          }
        }
      }
      if (rooms.size >= MAX_ROOMS)
      {
        return null;
      }
      room = makeRoom(roomId);
      rooms.set(roomId, room);
    }
    touch(room);
    return room;
  }

  function bumpRev(room)
  {
    room.rev = (room.rev || 0) + 1;
    return room.rev;
  }

  function withRev(room, event)
  {
    return Object.assign({ rev: room.rev || 0 }, event);
  }

  function snapshot(room)
  {
    return {
      type: 'snapshot',
      rev: room.rev || 0,
      strokes: room.strokes,
      live: Array.from(room.live.values()),
      viewport: room.viewport,
      canUndo: room.undo.length > 0,
      canRedo: room.redo.length > 0
    };
  }

  function undoOpPoints(op)
  {
    if (!op)
    {
      return 0;
    }
    if (op.type === 'add' && op.stroke && Array.isArray(op.stroke.points))
    {
      return op.stroke.points.length;
    }
    if ((op.type === 'erase' || op.type === 'clear') && Array.isArray(op.strokes))
    {
      let total = 0;
      for (const stroke of op.strokes)
      {
        total += stroke.points ? stroke.points.length : 0;
      }
      return total;
    }
    return 0;
  }

  function undoStackPoints(stack)
  {
    let total = 0;
    for (const op of stack)
    {
      total += undoOpPoints(op);
    }
    return total;
  }

  function trimHistoryStack(stack)
  {
    while (stack.length > MAX_UNDO || undoStackPoints(stack) > MAX_UNDO_POINTS)
    {
      if (stack.length <= 1)
      {
        break;
      }
      stack.shift();
    }
  }

  function clampOpToPointBudget(op, budget)
  {
    if (!op || budget <= 0)
    {
      return null;
    }
    if (undoOpPoints(op) <= budget)
    {
      return op;
    }
    if (op.type === 'add')
    {
      return null;
    }
    if (op.type !== 'erase' && op.type !== 'clear')
    {
      return null;
    }
    const kept = [];
    let used = 0;
    for (const stroke of op.strokes || [])
    {
      const n = stroke.points ? stroke.points.length : 0;
      if (used + n > budget)
      {
        break;
      }
      kept.push(stroke);
      used += n;
    }
    return {
      type: op.type,
      strokes: kept,
      removed: op.type === 'erase' ? kept : op.removed
    };
  }

  function pushUndo(room, op)
  {
    // Drop redo history: it can mirror large clear snapshots and grow without bound.
    room.redo = [];
    const fitted = clampOpToPointBudget(op, MAX_UNDO_POINTS);
    if (!fitted)
    {
      return;
    }
    room.undo.push(fitted);
    trimHistoryStack(room.undo);
    // Ensure the newest op itself cannot exceed the budget alone.
    if (undoStackPoints(room.undo) > MAX_UNDO_POINTS && room.undo.length === 1)
    {
      const only = clampOpToPointBudget(room.undo[0], MAX_UNDO_POINTS);
      room.undo = only ? [only] : [];
    }
  }

  function removeLatestDrawnStroke(room)
  {
    if (room.strokes.length === 0)
    {
      return null;
    }
    let bestIdx = room.strokes.length - 1;
    let bestSeq = -Infinity;
    for (let i = 0; i < room.strokes.length; i++)
    {
      const stroke = room.strokes[i];
      const seq = typeof stroke.seq === 'number' ? stroke.seq : 0;
      if (seq > bestSeq || (seq === bestSeq && i >= bestIdx))
      {
        bestSeq = seq;
        bestIdx = i;
      }
    }
    const [stroke] = room.strokes.splice(bestIdx, 1);
    let op = null;
    for (let i = room.undo.length - 1; i >= 0; i--)
    {
      const entry = room.undo[i];
      if (entry.type === 'add' && entry.stroke && entry.stroke.id === stroke.id)
      {
        op = room.undo.splice(i, 1)[0];
        break;
      }
    }
    if (!op)
    {
      op = { type: 'add', stroke };
    }
    room.redo.push(op);
    trimHistoryStack(room.redo);
    bumpRev(room);
    return withRev(room, {
      type: 'history',
      strokes: room.strokes,
      canUndo: room.strokes.length > 0 || room.undo.length > 0,
      canRedo: room.redo.length > 0
    });
  }

  function applyUndo(room)
  {
    const top = room.undo[room.undo.length - 1];
    if (!top)
    {
      return null;
    }
    // Erase/clear stay stack-ordered (restore). Stroke adds undo in draw
    // order (highest client seq), not HTTP/WS arrival order.
    if (top.type === 'erase' || top.type === 'clear')
    {
      const op = room.undo.pop();
      room.strokes = op.strokes.concat(room.strokes);
      room.strokes.sort(compareStrokeOrder);
      room.redo.push(op);
      trimHistoryStack(room.redo);
      bumpRev(room);
      return withRev(room, {
        type: 'history',
        strokes: room.strokes,
        canUndo: room.strokes.length > 0 || room.undo.length > 0,
        canRedo: room.redo.length > 0
      });
    }
    return removeLatestDrawnStroke(room);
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
      insertStrokeOrdered(room.strokes, op.stroke);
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
    trimHistoryStack(room.undo);
    bumpRev(room);
    return withRev(room, {
      type: 'history',
      strokes: room.strokes,
      canUndo: room.undo.length > 0,
      canRedo: room.redo.length > 0
    });
  }

  function canAcceptStroke(room, stroke)
  {
    if (room.strokes.length >= MAX_STROKES)
    {
      return false;
    }
    return countRoomPoints(room) + stroke.points.length <= MAX_ROOM_POINTS;
  }

  function handle(room, client, message)
  {
    if (!message || typeof message.type !== 'string')
    {
      return [];
    }

    const editor = client.role !== 'viewer';
    const out = [];

    if (message.type === 'resync')
    {
      // Viewers and editors may pull a fresh snapshot after a gap / lost event.
      // Cap frequency so a client cannot request multi‑MB snapshots in a tight loop.
      const now = Date.now();
      if (client._resyncAt && now - client._resyncAt < RESYNC_MIN_MS)
      {
        return out;
      }
      client._resyncAt = now;
      out.push(Object.assign(snapshot(room), { only: client.id }));
      return out;
    }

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
      // Do not revive a partial live preview for an already-committed stroke.
      if (room.strokes.some((item) => item.id === stroke.id))
      {
        return out;
      }
      if (countRoomPoints(room) - (room.live.get(stroke.id)?.points.length || 0) + stroke.points.length > MAX_ROOM_POINTS)
      {
        return out;
      }
      room.live.set(stroke.id, stroke);
      room.liveOwners.set(stroke.id, client.id);
      out.push(withRev(room, { type: 'live', stroke, except: client.id }));
      return out;
    }

    if (message.type === 'stroke')
    {
      const stroke = sanitizeStroke(message.stroke);
      if (!stroke)
      {
        if (message.stroke && typeof message.stroke.id === 'string')
        {
          room.live.delete(message.stroke.id);
          room.liveOwners.delete(message.stroke.id);
          out.push(withRev(room, { type: 'live-end', id: message.stroke.id, except: client.id }));
          out.push({ type: 'stroke-nack', id: message.stroke.id, reason: 'invalid', only: client.id });
        }
        return out;
      }
      room.live.delete(stroke.id);
      room.liveOwners.delete(stroke.id);
      const existing = room.strokes.find((item) => item.id === stroke.id);
      if (existing)
      {
        // Idempotent commit retries re-broadcast so mirrors that missed the
        // first event recover — but cap replay fanout to avoid multi‑MB floods.
        const now = Date.now();
        if (!room.replayWindow || now - room.replayWindow.at >= 1000)
        {
          room.replayWindow = { at: now, count: 0 };
        }
        if (room.replayWindow.count < STROKE_REPLAY_PER_SEC)
        {
          room.replayWindow.count += 1;
          out.push(withRev(room, {
            type: 'stroke',
            stroke: existing,
            canUndo: true,
            canRedo: room.redo.length > 0,
            except: client.id
          }));
        }
        out.push({ type: 'stroke-ack', id: stroke.id, only: client.id });
        return out;
      }
      if (!canAcceptStroke(room, stroke))
      {
        out.push(withRev(room, { type: 'live-end', id: stroke.id, except: client.id }));
        out.push({ type: 'stroke-nack', id: stroke.id, reason: 'limit', only: client.id });
        return out;
      }
      insertStrokeOrdered(room.strokes, stroke);
      pushUndo(room, { type: 'add', stroke });
      bumpRev(room);
      // Emit the durable stroke before live-end so a dropped trailing event
      // cannot clear the preview and leave the mirror with nothing.
      out.push(withRev(room, {
        type: 'stroke',
        stroke,
        canUndo: true,
        canRedo: false,
        except: client.id
      }));
      out.push(withRev(room, { type: 'live-end', id: stroke.id, except: client.id }));
      out.push({ type: 'stroke-ack', id: stroke.id, only: client.id });
      return out;
    }

    if (message.type === 'cancel-live')
    {
      if (typeof message.id === 'string')
      {
        room.live.delete(message.id);
        room.liveOwners.delete(message.id);
        out.push(withRev(room, { type: 'live-end', id: message.id, except: client.id, cancel: true }));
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
      bumpRev(room);
      out.push(withRev(room, {
        type: 'erase',
        ids: removed.map((stroke) => stroke.id),
        canUndo: true,
        canRedo: false,
        except: client.id
      }));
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
      room.liveOwners.clear();
      pushUndo(room, { type: 'clear', strokes: previous });
      bumpRev(room);
      out.push(withRev(room, { type: 'history', strokes: [], canUndo: true, canRedo: false }));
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
      return [];
    }
    room.clients.delete(client);
    const events = [];
    for (const [id, ownerId] of [...room.liveOwners])
    {
      if (ownerId !== client.id)
      {
        continue;
      }
      const stroke = room.live.get(id);
      room.live.delete(id);
      room.liveOwners.delete(id);
      // Promote in-progress ink to committed strokes. Otherwise a reboot/reload
      // after a dropped commit permanently loses strokes that only lived in `live`.
      if (
        stroke
        && !room.strokes.some((item) => item.id === stroke.id)
        && canAcceptStroke(room, stroke)
      )
      {
        insertStrokeOrdered(room.strokes, stroke);
        pushUndo(room, { type: 'add', stroke });
        bumpRev(room);
        events.push(withRev(room, { type: 'stroke', stroke, canUndo: true, canRedo: false }));
        events.push(withRev(room, { type: 'live-end', id: stroke.id }));
      }
      else
      {
        events.push(withRev(room, { type: 'live-end', id, cancel: true }));
      }
    }
    touch(room);
    return events;
  }

  setInterval(prune, 10 * 60 * 1000).unref();

  return {
    isRoomId,
    getRoom,
    join,
    leave,
    snapshot,
    handle,
    rooms,
    countRoomPoints
  };
}

module.exports = {
  COLORS,
  WIDTHS,
  MAX_POINTS,
  MAX_STROKES,
  MAX_ROOM_POINTS,
  MAX_ROOMS,
  RESERVED_ROOM,
  isRoomId,
  sanitizeStroke,
  sanitizeViewport,
  compareStrokeOrder,
  insertStrokeOrdered,
  createRoomHub
};
