const fs = require('fs');
const path = require('path');

const ROOM_ID_RE = /^[a-z0-9]{4,12}$/;
const DEFAULT_ROOM = 'main';
const MAX_ROOMS = 200;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ROOM_IDLE_MS = 6 * 60 * 60 * 1000;
const EMPTY_ROOM_IDLE_MS = 30 * 60 * 1000;

function isRoomId(value)
{
  return typeof value === 'string' && ROOM_ID_RE.test(value);
}

function normalizeRoomId(value)
{
  const room = String(value || DEFAULT_ROOM).toLowerCase();
  return isRoomId(room) ? room : null;
}

function createSnapshotHub(options)
{
  const dataDir = options && options.dataDir
    ? options.dataDir
    : (process.env.MEL_DATA_DIR
      ? path.join(process.env.MEL_DATA_DIR, 'snapshots')
      : path.join(process.cwd(), 'data', 'snapshots'));
  const rooms = new Map();
  const listeners = new Map();

  function ensureDataDir()
  {
    try
    {
      fs.mkdirSync(dataDir, { recursive: true });
      return true;
    }
    catch (_err)
    {
      return false;
    }
  }

  function metaPath(roomId)
  {
    return path.join(dataDir, roomId + '.meta.json');
  }

  function imagePath(roomId)
  {
    return path.join(dataDir, roomId + '.bin');
  }

  function emptySnapshot(roomId)
  {
    return {
      roomId,
      version: 0,
      updatedAt: 0,
      senderId: '',
      mimeType: 'image/png',
      imageBuffer: null,
      width: 0,
      height: 0,
      empty: true
    };
  }

  function loadRoom(roomId)
  {
    if (rooms.has(roomId))
    {
      return rooms.get(roomId);
    }
    let snap = emptySnapshot(roomId);
    try
    {
      const raw = fs.readFileSync(metaPath(roomId), 'utf8');
      const meta = JSON.parse(raw);
      snap = {
        roomId,
        version: Number(meta.version) || 0,
        updatedAt: Number(meta.updatedAt) || 0,
        senderId: typeof meta.senderId === 'string' ? meta.senderId : '',
        mimeType: meta.mimeType === 'image/webp' ? 'image/webp' : 'image/png',
        imageBuffer: null,
        width: Number(meta.width) || 0,
        height: Number(meta.height) || 0,
        empty: !!meta.empty
      };
      if (!snap.empty)
      {
        snap.imageBuffer = fs.readFileSync(imagePath(roomId));
      }
    }
    catch (_err)
    {
      snap = emptySnapshot(roomId);
    }
    rooms.set(roomId, snap);
    return snap;
  }

  function persist(snap)
  {
    if (!ensureDataDir())
    {
      return;
    }
    try
    {
      const meta = {
        version: snap.version,
        updatedAt: snap.updatedAt,
        senderId: snap.senderId,
        mimeType: snap.mimeType,
        width: snap.width,
        height: snap.height,
        empty: snap.empty
      };
      fs.writeFileSync(metaPath(snap.roomId), JSON.stringify(meta));
      if (snap.empty || !snap.imageBuffer)
      {
        try
        {
          fs.unlinkSync(imagePath(snap.roomId));
        }
        catch (_err)
        {
        }
      }
      else
      {
        fs.writeFileSync(imagePath(snap.roomId), snap.imageBuffer);
      }
    }
    catch (_err)
    {
      // Persistence is best-effort; memory remains the source of truth.
    }
  }

  function touchListeners(roomId)
  {
    const set = listeners.get(roomId);
    if (!set)
    {
      return;
    }
    for (const client of set)
    {
      client.touchedAt = Date.now();
    }
  }

  function prune()
  {
    const now = Date.now();
    for (const [roomId, snap] of rooms)
    {
      const set = listeners.get(roomId);
      const active = set && set.size > 0;
      if (active)
      {
        continue;
      }
      const idle = snap.empty ? EMPTY_ROOM_IDLE_MS : ROOM_IDLE_MS;
      if (now - (snap.updatedAt || 0) > idle && rooms.size > 1)
      {
        rooms.delete(roomId);
        listeners.delete(roomId);
      }
    }
    if (rooms.size > MAX_ROOMS)
    {
      const ranked = [...rooms.entries()]
        .filter(([id]) => id !== DEFAULT_ROOM)
        .sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0));
      while (rooms.size > MAX_ROOMS && ranked.length)
      {
        const [id] = ranked.shift();
        rooms.delete(id);
        listeners.delete(id);
      }
    }
  }

  function getMeta(roomId)
  {
    const id = normalizeRoomId(roomId);
    if (!id)
    {
      return null;
    }
    const snap = loadRoom(id);
    return {
      room: id,
      version: snap.version,
      updatedAt: snap.updatedAt,
      senderId: snap.senderId,
      empty: snap.empty,
      width: snap.width,
      height: snap.height,
      mimeType: snap.mimeType
    };
  }

  function getImage(roomId)
  {
    const id = normalizeRoomId(roomId);
    if (!id)
    {
      return null;
    }
    const snap = loadRoom(id);
    return {
      room: id,
      version: snap.version,
      empty: snap.empty,
      mimeType: snap.mimeType,
      buffer: snap.empty ? null : snap.imageBuffer,
      width: snap.width,
      height: snap.height
    };
  }

  function putSnapshot(roomId, input)
  {
    const id = normalizeRoomId(roomId);
    if (!id)
    {
      return { error: 'bad_room' };
    }
    const senderId = typeof input.senderId === 'string' ? input.senderId.slice(0, 64) : '';
    if (!senderId)
    {
      return { error: 'bad_client' };
    }
    const empty = !!input.empty;
    let buffer = null;
    let mimeType = 'image/png';
    if (!empty)
    {
      if (!Buffer.isBuffer(input.buffer) || input.buffer.length < 1)
      {
        return { error: 'bad_image' };
      }
      if (input.buffer.length > MAX_IMAGE_BYTES)
      {
        return { error: 'too_large' };
      }
      buffer = Buffer.from(input.buffer);
      mimeType = input.mimeType === 'image/webp' ? 'image/webp' : 'image/png';
    }
    prune();
    if (!rooms.has(id) && rooms.size >= MAX_ROOMS && id !== DEFAULT_ROOM)
    {
      prune();
      if (rooms.size >= MAX_ROOMS)
      {
        return { error: 'room_unavailable' };
      }
    }
    const snap = loadRoom(id);
    snap.version += 1;
    snap.updatedAt = Date.now();
    snap.senderId = senderId;
    snap.empty = empty;
    snap.mimeType = mimeType;
    snap.imageBuffer = empty ? null : buffer;
    snap.width = empty ? 0 : Math.max(0, Math.min(8192, Number(input.width) || 0));
    snap.height = empty ? 0 : Math.max(0, Math.min(8192, Number(input.height) || 0));
    rooms.set(id, snap);
    persist(snap);
    touchListeners(id);
    const event = {
      type: 'snapshot-updated',
      room: id,
      version: snap.version,
      senderId: snap.senderId,
      updatedAt: snap.updatedAt,
      empty: snap.empty,
      width: snap.width,
      height: snap.height
    };
    return { ok: true, version: snap.version, event, meta: getMeta(id) };
  }

  function subscribe(roomId, client)
  {
    const id = normalizeRoomId(roomId);
    if (!id)
    {
      return null;
    }
    loadRoom(id);
    let set = listeners.get(id);
    if (!set)
    {
      set = new Set();
      listeners.set(id, set);
    }
    client.touchedAt = Date.now();
    set.add(client);
    return getMeta(id);
  }

  function unsubscribe(roomId, client)
  {
    const id = normalizeRoomId(roomId);
    if (!id)
    {
      return;
    }
    const set = listeners.get(id);
    if (!set)
    {
      return;
    }
    set.delete(client);
    if (set.size === 0)
    {
      listeners.delete(id);
    }
  }

  function listListeners(roomId)
  {
    const id = normalizeRoomId(roomId);
    if (!id)
    {
      return [];
    }
    const set = listeners.get(id);
    return set ? [...set] : [];
  }

  setInterval(() => prune(), 10 * 60 * 1000).unref();

  return {
    isRoomId,
    normalizeRoomId,
    getMeta,
    getImage,
    putSnapshot,
    subscribe,
    unsubscribe,
    listListeners,
    rooms,
    dataDir,
    MAX_IMAGE_BYTES,
    DEFAULT_ROOM
  };
}

module.exports = {
  isRoomId,
  normalizeRoomId,
  createSnapshotHub,
  DEFAULT_ROOM,
  MAX_IMAGE_BYTES,
  MAX_ROOMS
};
