(function ()
{
  const Geo = window.MelGeometry;
  const COLORS = ['#f5f5f0', '#ffe066', '#66d9ff', '#ff7aa2'];
  const WIDTHS = [2.4, 4.6, 8.2];
  const BOARD = '#161b18';
  const DEFAULT_ROOM = 'main';

  const canvas = document.getElementById('board');
  const ctx = canvas.getContext('2d', { alpha: false });
  const params = new URLSearchParams(location.search);
  const viewMode = params.get('view') === '1';

  const state = {
    room: ensureRoom(),
    clientId: makeId(),
    strokes: [],
    liveRemote: new Map(),
    current: null,
    tool: 'draw',
    color: COLORS[0],
    width: WIDTHS[1],
    grid: false,
    scale: 1,
    panX: 0,
    panY: 0,
    follow: true,
    presenterView: null,
    canUndo: false,
    canRedo: false,
    connected: false
  };

  const pointers = new Map();
  let gesture = null;
  let spaceDown = false;
  let drawSession = null;
  let eraseSession = null;
  let panSession = null;
  let pinchSession = null;
  let ignoreDrawUntilUp = false;
  let renderQueued = false;
  let socket = null;
  let eventSource = null;
  let reconnectTimer = 0;
  let liveTimer = 0;
  let viewTimer = 0;
  let toastTimer = 0;
  let snapshotTimer = 0;
  let dpr = 1;
  let wsFailCount = 0;
  let awaitingSnapshot = false;
  let localRedo = [];
  let drawSeq = 0;
  let lastRev = 0;
  let resyncInFlight = false;
  let resyncTimer = 0;
  let liveReconcileTimer = 0;
  let outboundFlushTimer = 0;
  let httpChain = Promise.resolve();
  const pendingAcks = new Map();
  const outboundQueue = [];
  const ACK_RETRY_MS = 700;
  const ACK_MAX_ATTEMPTS = 40;
  const SNAPSHOT_TIMEOUT_MS = 2000;
  const LIVE_END_GRACE_MS = 1200;
  const syncDebug = {
    lastCommitPoints: [],
    lastWirePoints: [],
    droppedCancel: 0,
    pointerCancels: 0,
    transport: null
  };

  const ui = {
    toolbar: document.getElementById('toolbar'),
    showToolbarBtn: document.getElementById('showToolbarBtn'),
    hideToolbarBtn: document.getElementById('hideToolbarBtn'),
    zoomLabel: document.getElementById('zoomLabel'),
    statusChip: document.getElementById('statusChip'),
    viewerBar: document.getElementById('viewerBar'),
    followToggle: document.getElementById('followToggle'),
    toast: document.getElementById('toast'),
    confirmClear: document.getElementById('confirmClear'),
    eraseBtn: document.getElementById('eraseBtn'),
    handBtn: document.getElementById('handBtn'),
    gridBtn: document.getElementById('gridBtn'),
    undoBtn: document.getElementById('undoBtn'),
    redoBtn: document.getElementById('redoBtn')
  };

  function makeId()
  {
    if (window.crypto && crypto.randomUUID)
    {
      return crypto.randomUUID();
    }
    return 'id-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  function ensureRoom()
  {
    const existing = (params.get('room') || '').toLowerCase();
    if (/^[a-z0-9]{4,12}$/.test(existing))
    {
      return existing;
    }
    if (params.has('room'))
    {
      params.delete('room');
      const query = params.toString();
      history.replaceState(null, '', location.pathname + (query ? '?' + query : ''));
    }
    return DEFAULT_ROOM;
  }

  function resize()
  {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = window.innerWidth;
    const h = window.innerHeight;
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(h * dpr));
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    if (state.panX === 0 && state.panY === 0 && state.scale === 1 && state.strokes.length === 0)
    {
      state.panX = w / 2;
      state.panY = h / 2;
    }
    requestRender();
  }

  function requestRender()
  {
    if (renderQueued)
    {
      return;
    }
    renderQueued = true;
    requestAnimationFrame(render);
  }

  function drawStroke(target, stroke)
  {
    const points = stroke.points;
    if (!points || points.length === 0)
    {
      return;
    }
    target.strokeStyle = stroke.color;
    target.fillStyle = stroke.color;
    target.lineWidth = stroke.width;
    target.lineCap = 'round';
    target.lineJoin = 'round';
    target.globalAlpha = 0.94;

    if (points.length === 1)
    {
      target.beginPath();
      target.arc(points[0].x, points[0].y, stroke.width / 2, 0, Math.PI * 2);
      target.fill();
      target.globalAlpha = 1;
      return;
    }

    target.beginPath();
    target.moveTo(points[0].x, points[0].y);
    if (points.length === 2)
    {
      target.lineTo(points[1].x, points[1].y);
    }
    else
    {
      for (let i = 1; i < points.length - 1; i++)
      {
        const midX = (points[i].x + points[i + 1].x) / 2;
        const midY = (points[i].y + points[i + 1].y) / 2;
        target.quadraticCurveTo(points[i].x, points[i].y, midX, midY);
      }
      const last = points[points.length - 1];
      target.lineTo(last.x, last.y);
    }
    target.stroke();
    target.globalAlpha = 1;
  }

  function drawGrid(target, viewW, viewH)
  {
    const spacing = 32;
    const topLeft = Geo.screenToWorld(0, 0, state.panX, state.panY, state.scale);
    const bottomRight = Geo.screenToWorld(viewW, viewH, state.panX, state.panY, state.scale);
    const startX = Math.floor(topLeft.x / spacing) * spacing;
    const startY = Math.floor(topLeft.y / spacing) * spacing;
    const radius = Math.max(0.7, 1.15 / state.scale);
    target.fillStyle = 'rgba(245, 245, 240, 0.16)';
    for (let x = startX; x <= bottomRight.x; x += spacing)
    {
      for (let y = startY; y <= bottomRight.y; y += spacing)
      {
        target.beginPath();
        target.arc(x, y, radius, 0, Math.PI * 2);
        target.fill();
      }
    }
  }

  function render()
  {
    renderQueued = false;
    const viewW = window.innerWidth;
    const viewH = window.innerHeight;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = BOARD;
    ctx.fillRect(0, 0, viewW, viewH);
    ctx.save();
    ctx.translate(state.panX, state.panY);
    ctx.scale(state.scale, state.scale);
    if (state.grid)
    {
      drawGrid(ctx, viewW, viewH);
    }
    for (const stroke of state.strokes)
    {
      drawStroke(ctx, stroke);
    }
    for (const stroke of state.liveRemote.values())
    {
      drawStroke(ctx, stroke);
    }
    if (state.current)
    {
      drawStroke(ctx, state.current);
    }
    ctx.restore();
    ui.zoomLabel.textContent = Math.round(state.scale * 100) + '%';
  }

  function worldFromEvent(event)
  {
    return Geo.screenToWorld(event.clientX, event.clientY, state.panX, state.panY, state.scale);
  }

  function setStatus(text, ok)
  {
    ui.statusChip.textContent = text;
    ui.statusChip.style.color = ok ? '#b7e0b0' : '#c9cfc8';
  }

  function showToast(text)
  {
    ui.toast.textContent = text;
    ui.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ui.toast.classList.add('hidden'), 2200);
  }

  function wireStroke(stroke)
  {
    // Send the full point path. Aggressive RDP (epsilon ~1+) was collapsing
    // real handwriting curves to 1–2 points on the mirror while the tablet
    // kept the dense local stroke — the exact "ошмётки" failure mode.
    const points = Array.isArray(stroke.points) ? stroke.points.slice(0, 2500) : [];
    const wire = {
      id: stroke.id,
      color: stroke.color,
      width: stroke.width,
      type: 'chalk',
      points
    };
    if (typeof stroke.seq === 'number' && Number.isFinite(stroke.seq))
    {
      wire.seq = stroke.seq;
    }
    return wire;
  }

  function strokeSeq(stroke, fallbackIndex)
  {
    if (stroke && typeof stroke.seq === 'number' && Number.isFinite(stroke.seq))
    {
      return stroke.seq;
    }
    return typeof fallbackIndex === 'number' ? fallbackIndex : 0;
  }

  function compareStrokeSeq(a, b)
  {
    const aSeq = strokeSeq(a, 0);
    const bSeq = strokeSeq(b, 0);
    if (aSeq !== bSeq)
    {
      return aSeq - bSeq;
    }
    return String(a && a.id || '').localeCompare(String(b && b.id || ''));
  }

  function sortStrokesBySeq(strokes)
  {
    strokes.sort(compareStrokeSeq);
    return strokes;
  }

  function indexOfLatestStroke(strokes)
  {
    if (!strokes.length)
    {
      return -1;
    }
    let bestIdx = strokes.length - 1;
    let bestSeq = -Infinity;
    for (let i = 0; i < strokes.length; i++)
    {
      const seq = strokeSeq(strokes[i], i);
      if (seq > bestSeq || (seq === bestSeq && i >= bestIdx))
      {
        bestSeq = seq;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function rememberDrawSeq(stroke)
  {
    if (stroke && typeof stroke.seq === 'number' && stroke.seq > drawSeq)
    {
      drawSeq = stroke.seq;
    }
  }

  function flushOutbound()
  {
    if (!outboundQueue.length)
    {
      return;
    }
    const queued = outboundQueue.splice(0, outboundQueue.length);
    for (const message of queued)
    {
      dispatchSend(message);
    }
  }

  function scheduleOutboundFlush()
  {
    if (outboundFlushTimer)
    {
      return;
    }
    outboundFlushTimer = setTimeout(() =>
    {
      outboundFlushTimer = 0;
      if (state.connected)
      {
        flushOutbound();
      }
    }, 400);
  }

  function postHttpMessage(message)
  {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 8000) : 0;
    return fetch('/api/message', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        room: state.room,
        client: state.clientId,
        message
      }),
      signal: controller ? controller.signal : undefined
    }).then((res) =>
    {
      if (!res.ok)
      {
        outboundQueue.push(message);
        scheduleOutboundFlush();
        throw new Error('http_' + res.status);
      }
    }).catch((err) =>
    {
      if (!(err && String(err.message || '').indexOf('http_') === 0))
      {
        outboundQueue.push(message);
        scheduleOutboundFlush();
      }
      throw err;
    }).finally(() =>
    {
      if (timer)
      {
        clearTimeout(timer);
      }
    });
  }

  function dispatchSend(message)
  {
    if (socket && socket.readyState === 1)
    {
      try
      {
        socket.send(JSON.stringify(message));
        return true;
      }
      catch (_err)
      {
        outboundQueue.push(message);
        scheduleOutboundFlush();
        return false;
      }
    }
    if (eventSource)
    {
      // Serialize POSTs so live cannot race ahead of / behind its stroke commit.
      httpChain = httpChain.then(() => postHttpMessage(message), () => postHttpMessage(message));
      return true;
    }
    outboundQueue.push(message);
    scheduleOutboundFlush();
    return false;
  }

  function send(message)
  {
    dispatchSend(message);
  }

  function requestResync()
  {
    if (resyncInFlight)
    {
      return;
    }
    resyncInFlight = true;
    send({ type: 'resync' });
    clearTimeout(resyncTimer);
    resyncTimer = setTimeout(() =>
    {
      resyncInFlight = false;
      resyncTimer = 0;
    }, 1500);
  }

  function noteRev(message)
  {
    if (!message || typeof message.rev !== 'number' || !Number.isFinite(message.rev))
    {
      return;
    }
    if (lastRev > 0 && message.rev > lastRev + 1)
    {
      requestResync();
    }
    if (message.rev > lastRev)
    {
      lastRev = message.rev;
    }
  }

  function scheduleLiveReconcile()
  {
    clearTimeout(liveReconcileTimer);
    liveReconcileTimer = setTimeout(() =>
    {
      liveReconcileTimer = 0;
      const now = Date.now();
      let needsResync = false;
      for (const [id, stroke] of state.liveRemote)
      {
        if (state.strokes.some((item) => item.id === id))
        {
          state.liveRemote.delete(id);
          continue;
        }
        if (stroke && stroke._endedAt && now - stroke._endedAt >= LIVE_END_GRACE_MS)
        {
          needsResync = true;
        }
        else if (stroke && stroke._seenAt && now - stroke._seenAt >= 3500)
        {
          // Live preview never followed by a commit — ask the server.
          needsResync = true;
        }
      }
      if (needsResync)
      {
        requestResync();
      }
      requestRender();
    }, LIVE_END_GRACE_MS);
  }

  function clearAckTimer(entry)
  {
    if (entry && entry.timer)
    {
      clearTimeout(entry.timer);
      entry.timer = 0;
    }
  }

  function scheduleAckRetry(id)
  {
    const entry = pendingAcks.get(id);
    if (!entry)
    {
      return;
    }
    clearAckTimer(entry);
    const delay = entry.attempts >= ACK_MAX_ATTEMPTS
      ? Math.min(5000, ACK_RETRY_MS * 4)
      : ACK_RETRY_MS;
    entry.timer = setTimeout(() =>
    {
      const current = pendingAcks.get(id);
      if (!current)
      {
        return;
      }
      // Keep retrying while the stroke is still on the local board. Giving up
      // left mirrors missing ink that the phone still showed.
      if (!state.strokes.some((stroke) => stroke && stroke.id === id))
      {
        pendingAcks.delete(id);
        return;
      }
      current.attempts += 1;
      send({ type: 'stroke', stroke: current.wire });
      scheduleAckRetry(id);
    }, delay);
  }

  function queueStrokeCommit(stroke)
  {
    const wire = wireStroke(stroke);
    const prev = pendingAcks.get(stroke.id);
    clearAckTimer(prev);
    pendingAcks.set(stroke.id, { wire, attempts: 0, timer: 0 });
    syncDebug.lastCommitPoints.push(stroke.points.length);
    syncDebug.lastWirePoints.push(wire.points.length);
    if (syncDebug.lastCommitPoints.length > 40)
    {
      syncDebug.lastCommitPoints.shift();
      syncDebug.lastWirePoints.shift();
    }
    send({ type: 'stroke', stroke: wire });
    scheduleAckRetry(stroke.id);
  }

  function markSynced()
  {
    awaitingSnapshot = false;
    clearTimeout(snapshotTimer);
    snapshotTimer = 0;
    state.connected = true;
    setStatus('на связи', true);
    flushOutbound();
    for (const [id, entry] of pendingAcks)
    {
      send({ type: 'stroke', stroke: entry.wire });
      scheduleAckRetry(id);
    }
  }

  function markDisconnected()
  {
    awaitingSnapshot = false;
    clearTimeout(snapshotTimer);
    snapshotTimer = 0;
    state.connected = false;
    setStatus('нет связи', false);
  }

  function applySnapshot(message)
  {
    resyncInFlight = false;
    if (typeof message.rev === 'number' && Number.isFinite(message.rev))
    {
      lastRev = Math.max(lastRev, message.rev);
    }
    const incoming = Array.isArray(message.strokes) ? message.strokes : [];
    const serverIds = new Set(incoming.map((stroke) => stroke.id));
    const unsynced = state.strokes.filter((stroke) => stroke && stroke.id && !serverIds.has(stroke.id));
    for (const stroke of incoming)
    {
      rememberDrawSeq(stroke);
    }
    for (const stroke of unsynced)
    {
      rememberDrawSeq(stroke);
    }
    // Merge then sort by client draw seq so array order never drives Undo.
    state.strokes = sortStrokesBySeq(incoming.concat(unsynced));
    state.liveRemote = new Map();
    for (const stroke of message.live || [])
    {
      if (!serverIds.has(stroke.id))
      {
        stroke._seenAt = Date.now();
        state.liveRemote.set(stroke.id, stroke);
      }
    }
    state.canUndo = state.strokes.length > 0 || !!message.canUndo;
    state.canRedo = localRedo.length > 0 || !!message.canRedo;
    if (message.viewport)
    {
      state.presenterView = message.viewport;
      if (viewMode && state.follow)
      {
        applyPresenterView();
      }
    }
    markSynced();
    syncHistoryButtons();
    requestRender();
    for (const stroke of unsynced)
    {
      queueStrokeCommit(stroke);
    }
  }

  function applyRemote(message)
  {
    if (!message || !message.type)
    {
      return;
    }
    if (message.type === 'snapshot')
    {
      applySnapshot(message);
      return;
    }
    if (message.type !== 'stroke-ack' && message.type !== 'stroke-nack')
    {
      noteRev(message);
    }
    if (message.type === 'stroke')
    {
      state.liveRemote.delete(message.stroke.id);
      rememberDrawSeq(message.stroke);
      const existingIdx = state.strokes.findIndex((stroke) => stroke.id === message.stroke.id);
      if (existingIdx < 0)
      {
        state.strokes.push(message.stroke);
        sortStrokesBySeq(state.strokes);
      }
      else
      {
        // Prefer the longer durable path if a retry/resync replaces a stub.
        const existing = state.strokes[existingIdx];
        const incomingPoints = message.stroke.points ? message.stroke.points.length : 0;
        const existingPoints = existing.points ? existing.points.length : 0;
        if (incomingPoints >= existingPoints)
        {
          state.strokes[existingIdx] = message.stroke;
        }
      }
      const pending = pendingAcks.get(message.stroke.id);
      if (pending)
      {
        clearAckTimer(pending);
        pendingAcks.delete(message.stroke.id);
      }
      state.canUndo = message.canUndo !== false || state.strokes.length > 0;
      state.canRedo = localRedo.length > 0;
      syncHistoryButtons();
      requestRender();
      return;
    }
    if (message.type === 'stroke-ack')
    {
      const pending = pendingAcks.get(message.id);
      if (pending)
      {
        clearAckTimer(pending);
        pendingAcks.delete(message.id);
      }
      return;
    }
    if (message.type === 'stroke-nack')
    {
      const pending = pendingAcks.get(message.id);
      if (!pending)
      {
        return;
      }
      if (message.reason === 'invalid')
      {
        clearAckTimer(pending);
        pendingAcks.delete(message.id);
        return;
      }
      // Keep retrying on transient limit/network pressure so ink is not lost on reload.
      if (pending.attempts >= ACK_MAX_ATTEMPTS)
      {
        clearAckTimer(pending);
        pendingAcks.delete(message.id);
        return;
      }
      pending.attempts += 1;
      send({ type: 'stroke', stroke: pending.wire });
      scheduleAckRetry(message.id);
      return;
    }
    if (message.type === 'live')
    {
      if (state.current && message.stroke.id === state.current.id)
      {
        return;
      }
      // Never let a stale/partial live overlay replace an already-committed stroke.
      if (state.strokes.some((stroke) => stroke.id === message.stroke.id))
      {
        state.liveRemote.delete(message.stroke.id);
        return;
      }
      const prev = state.liveRemote.get(message.stroke.id);
      const incomingPoints = message.stroke.points ? message.stroke.points.length : 0;
      const prevPoints = prev && prev.points ? prev.points.length : 0;
      // Ignore out-of-order older live chunks after a denser preview arrived.
      if (prev && incomingPoints < prevPoints)
      {
        return;
      }
      message.stroke._seenAt = Date.now();
      if (prev && prev._endedAt)
      {
        message.stroke._endedAt = prev._endedAt;
      }
      state.liveRemote.set(message.stroke.id, message.stroke);
      requestRender();
      return;
    }
    if (message.type === 'live-end')
    {
      if (state.strokes.some((stroke) => stroke.id === message.id))
      {
        state.liveRemote.delete(message.id);
        requestRender();
        return;
      }
      // Explicit cancel drops the preview. Commit-path live-end must NOT wipe
      // ink before the durable stroke event — otherwise a lost stroke leaves a
      // permanent hole (or a truncated tick if only an early live arrived).
      if (message.cancel)
      {
        state.liveRemote.delete(message.id);
        requestRender();
        return;
      }
      const live = state.liveRemote.get(message.id);
      if (live)
      {
        live._endedAt = Date.now();
        scheduleLiveReconcile();
      }
      else
      {
        // live-end without preview and without stroke → likely missed the commit.
        scheduleLiveReconcile();
        requestResync();
      }
      requestRender();
      return;
    }
    if (message.type === 'erase')
    {
      const ids = new Set(message.ids || []);
      state.strokes = state.strokes.filter((stroke) => !ids.has(stroke.id));
      state.canUndo = true;
      state.canRedo = false;
      syncHistoryButtons();
      requestRender();
      return;
    }
    if (message.type === 'history')
    {
      if (typeof message.rev === 'number' && message.rev >= lastRev)
      {
        lastRev = message.rev;
      }
      const incoming = Array.isArray(message.strokes) ? message.strokes : [];
      const serverIds = new Set(incoming.map((stroke) => stroke.id));
      const unsynced = state.strokes.filter((stroke) => stroke && stroke.id && !serverIds.has(stroke.id) && pendingAcks.has(stroke.id));
      for (const stroke of incoming)
      {
        rememberDrawSeq(stroke);
      }
      state.strokes = sortStrokesBySeq(incoming.concat(unsynced));
      state.liveRemote.clear();
      for (const [id, entry] of [...pendingAcks])
      {
        if (serverIds.has(id) || !unsynced.some((stroke) => stroke.id === id))
        {
          clearAckTimer(entry);
          pendingAcks.delete(id);
        }
      }
      state.canUndo = state.strokes.length > 0 || !!message.canUndo;
      state.canRedo = localRedo.length > 0 || !!message.canRedo;
      syncHistoryButtons();
      requestRender();
      for (const stroke of unsynced)
      {
        queueStrokeCommit(stroke);
      }
      return;
    }
    if (message.type === 'viewport' && message.viewport)
    {
      state.presenterView = message.viewport;
      if (viewMode && state.follow)
      {
        applyPresenterView();
      }
    }
  }

  function applyPresenterView()
  {
    const view = state.presenterView;
    if (!view)
    {
      return;
    }
    state.scale = Geo.clampScale(view.scale);
    state.panX = window.innerWidth / 2 - view.cx * state.scale;
    state.panY = window.innerHeight / 2 - view.cy * state.scale;
    requestRender();
  }

  function currentViewport()
  {
    return {
      cx: (window.innerWidth / 2 - state.panX) / state.scale,
      cy: (window.innerHeight / 2 - state.panY) / state.scale,
      scale: state.scale
    };
  }

  function scheduleViewportSend()
  {
    if (viewMode)
    {
      return;
    }
    clearTimeout(viewTimer);
    viewTimer = setTimeout(() =>
    {
      send({ type: 'viewport', viewport: currentViewport() });
    }, 40);
  }

  function armSnapshotWatch(onTimeout)
  {
    awaitingSnapshot = true;
    clearTimeout(snapshotTimer);
    setStatus('подключение…', false);
    snapshotTimer = setTimeout(() =>
    {
      if (!awaitingSnapshot)
      {
        return;
      }
      awaitingSnapshot = false;
      onTimeout();
    }, SNAPSHOT_TIMEOUT_MS);
  }

  function connectWs()
  {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try
    {
      ws = new WebSocket(proto + '//' + location.host + '/ws');
    }
    catch (_err)
    {
      wsFailCount += 1;
      connectSse();
      return;
    }
    socket = ws;
    syncDebug.transport = 'ws';
    armSnapshotWatch(() =>
    {
      wsFailCount += 1;
      try
      {
        ws.close();
      }
      catch (_err)
      {
      }
      if (socket === ws)
      {
        socket = null;
      }
      if (!eventSource)
      {
        connectSse();
      }
    });
    ws.addEventListener('open', () =>
    {
      try
      {
        ws.send(JSON.stringify({
          type: 'hello',
          room: state.room,
          client: state.clientId,
          view: viewMode
        }));
      }
      catch (_err)
      {
        wsFailCount += 1;
        try
        {
          ws.close();
        }
        catch (_closeErr)
        {
        }
      }
      scheduleViewportSend();
    });
    ws.addEventListener('message', (event) =>
    {
      try
      {
        applyRemote(JSON.parse(event.data));
      }
      catch (_err)
      {
      }
    });
    ws.addEventListener('close', () =>
    {
      if (socket === ws)
      {
        socket = null;
        if (awaitingSnapshot)
        {
          wsFailCount += 1;
        }
        markDisconnected();
        if (!eventSource)
        {
          scheduleReconnect();
        }
      }
    });
    ws.addEventListener('error', () =>
    {
      wsFailCount += 1;
      try
      {
        ws.close();
      }
      catch (_err)
      {
      }
    });
  }

  function connectSse()
  {
    if (eventSource)
    {
      return;
    }
    const url = '/api/stream?room=' + encodeURIComponent(state.room)
      + '&client=' + encodeURIComponent(state.clientId)
      + (viewMode ? '&view=1' : '');
    const source = new EventSource(url);
    eventSource = source;
    syncDebug.transport = 'sse';
    armSnapshotWatch(() =>
    {
      try
      {
        source.close();
      }
      catch (_err)
      {
      }
      if (eventSource === source)
      {
        eventSource = null;
        markDisconnected();
        scheduleReconnect();
      }
    });
    source.onmessage = (event) =>
    {
      try
      {
        applyRemote(JSON.parse(event.data));
      }
      catch (_err)
      {
      }
    };
    source.onerror = () =>
    {
      source.close();
      if (eventSource === source)
      {
        eventSource = null;
        markDisconnected();
        scheduleReconnect();
      }
    };
  }

  function scheduleReconnect()
  {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, 700);
  }

  function connect()
  {
    if (socket || eventSource)
    {
      return;
    }
    // After repeated WS failures (common behind some reverse proxies), prefer SSE.
    if (!window.WebSocket || wsFailCount >= 1)
    {
      connectSse();
      return;
    }
    connectWs();
  }

  function performUndo()
  {
    if (viewMode)
    {
      return;
    }
    if (state.current)
    {
      cancelDraw();
    }
    // Strict LIFO by client draw seq — never by array tail (snapshot merges and
    // out-of-order commits can scramble array order).
    const idx = indexOfLatestStroke(state.strokes);
    if (idx < 0)
    {
      state.canUndo = false;
      syncHistoryButtons();
      send({ type: 'undo' });
      return;
    }
    const [last] = state.strokes.splice(idx, 1);
    localRedo.push(last);
    const pending = pendingAcks.get(last.id);
    if (pending)
    {
      clearAckTimer(pending);
      pendingAcks.delete(last.id);
      // Stroke may or may not have landed; erase by exact id is idempotent.
      send({ type: 'erase', ids: [last.id] });
    }
    else
    {
      // Server undo also removes highest-seq stroke, matching local LIFO.
      send({ type: 'undo' });
    }
    state.canUndo = state.strokes.length > 0;
    state.canRedo = true;
    syncHistoryButtons();
    requestRender();
  }

  function performRedo()
  {
    if (viewMode)
    {
      return;
    }
    const stroke = localRedo.pop();
    if (stroke)
    {
      rememberDrawSeq(stroke);
      state.strokes.push(stroke);
      sortStrokesBySeq(state.strokes);
      state.canUndo = true;
      state.canRedo = localRedo.length > 0;
      syncHistoryButtons();
      queueStrokeCommit(stroke);
      requestRender();
      return;
    }
    send({ type: 'redo' });
  }

  function performClear()
  {
    if (viewMode)
    {
      return;
    }
    for (const entry of pendingAcks.values())
    {
      clearAckTimer(entry);
    }
    pendingAcks.clear();
    localRedo = [];
    state.strokes = [];
    state.liveRemote.clear();
    state.canUndo = false;
    state.canRedo = false;
    syncHistoryButtons();
    requestRender();
    send({ type: 'clear' });
  }

  function syncHistoryButtons()
  {
    ui.undoBtn.disabled = !state.canUndo;
    ui.redoBtn.disabled = !state.canRedo;
  }

  function setTool(tool)
  {
    state.tool = tool;
    ui.eraseBtn.classList.toggle('active', tool === 'erase');
    ui.handBtn.classList.toggle('active', tool === 'hand');
    document.body.classList.toggle('hand-mode', tool === 'hand');
    if (tool === 'draw')
    {
      ui.eraseBtn.classList.remove('active');
      ui.handBtn.classList.remove('active');
    }
  }

  function beginDraw(event)
  {
    const point = worldFromEvent(event);
    drawSeq += 1;
    state.current = {
      id: makeId(),
      seq: drawSeq,
      color: state.color,
      width: state.width,
      type: 'chalk',
      points: [point]
    };
    drawSession = {
      pointerId: event.pointerId,
      startedAt: performance.now(),
      startX: event.clientX,
      startY: event.clientY,
      moved: 0
    };
    requestRender();
  }

  function addDrawPoint(event)
  {
    if (!state.current || !drawSession)
    {
      return;
    }
    const point = worldFromEvent(event);
    const last = state.current.points[state.current.points.length - 1];
    const touchBoost = event.pointerType === 'touch' ? 1.45 : 1;
    const minDist = (1.15 * touchBoost) / state.scale;
    if (Math.hypot(point.x - last.x, point.y - last.y) < minDist)
    {
      return;
    }
    if (state.current.points.length >= 2500)
    {
      return;
    }
    state.current.points.push(point);
    drawSession.moved = Math.max(
      drawSession.moved,
      Math.hypot(event.clientX - drawSession.startX, event.clientY - drawSession.startY)
    );
    scheduleLive();
    requestRender();
  }

  function scheduleLive()
  {
    if (!state.current)
    {
      return;
    }
    if (liveTimer)
    {
      return;
    }
    const pointCount = state.current.points.length;
    // Keep live previews lighter than commits; still send the full current path
    // so the mirror never sticks on a 1–2 point prefix if a commit is delayed.
    const delay = pointCount > 400 ? 90 : (pointCount > 120 ? 60 : 45);
    liveTimer = setTimeout(() =>
    {
      liveTimer = 0;
      if (state.current)
      {
        send({ type: 'live', stroke: wireStroke(state.current) });
      }
    }, delay);
  }

  function finishDraw()
  {
    clearTimeout(liveTimer);
    liveTimer = 0;
    if (!state.current)
    {
      drawSession = null;
      return;
    }
    const stroke = state.current;
    state.current = null;
    drawSession = null;
    state.strokes.push(stroke);
    localRedo = [];
    state.canUndo = true;
    state.canRedo = false;
    syncHistoryButtons();
    queueStrokeCommit(stroke);
    requestRender();
  }

  function cancelDraw()
  {
    clearTimeout(liveTimer);
    liveTimer = 0;
    if (state.current)
    {
      send({ type: 'cancel-live', id: state.current.id });
    }
    state.current = null;
    drawSession = null;
    requestRender();
  }

  function eraseAt(event)
  {
    const point = worldFromEvent(event);
    const radius = 18 / state.scale;
    const hit = [];
    for (const stroke of state.strokes)
    {
      if (Geo.strokeHits(stroke, point.x, point.y, radius))
      {
        hit.push(stroke.id);
      }
    }
    if (hit.length === 0)
    {
      return;
    }
    const ids = new Set(hit);
    const removed = state.strokes.filter((stroke) => ids.has(stroke.id));
    state.strokes = state.strokes.filter((stroke) => !ids.has(stroke.id));
    for (const stroke of removed)
    {
      eraseSession.removed.push(stroke);
    }
    requestRender();
  }

  function finishErase()
  {
    if (!eraseSession)
    {
      return;
    }
    const ids = eraseSession.removed.map((stroke) => stroke.id);
    eraseSession = null;
    if (ids.length === 0)
    {
      return;
    }
    state.canUndo = true;
    state.canRedo = false;
    syncHistoryButtons();
    send({ type: 'erase', ids });
  }

  function startPan(event)
  {
    panSession = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      panX: state.panX,
      panY: state.panY
    };
    document.body.classList.add('panning');
  }

  function movePan(event)
  {
    if (!panSession)
    {
      return;
    }
    state.panX = panSession.panX + (event.clientX - panSession.x);
    state.panY = panSession.panY + (event.clientY - panSession.y);
    if (viewMode)
    {
      state.follow = false;
      ui.followToggle.checked = false;
    }
    scheduleViewportSend();
    requestRender();
  }

  function endPan()
  {
    panSession = null;
    document.body.classList.remove('panning');
  }

  function activePoints()
  {
    return Array.from(pointers.values());
  }

  function startPinch()
  {
    const pts = activePoints();
    if (pts.length < 2)
    {
      return;
    }
    const a = pts[0];
    const b = pts[1];
    pinchSession = {
      mid: Geo.midpoint(a, b),
      dist: Geo.distance(a, b)
    };
    gesture = 'pinch';
  }

  function movePinch()
  {
    const pts = activePoints();
    if (pts.length < 2 || !pinchSession)
    {
      return;
    }
    const a = pts[0];
    const b = pts[1];
    const nextMid = Geo.midpoint(a, b);
    const nextDist = Geo.distance(a, b);
    const next = Geo.applyPinch(
      state.panX,
      state.panY,
      state.scale,
      pinchSession.mid,
      nextMid,
      pinchSession.dist,
      nextDist
    );
    state.scale = next.scale;
    state.panX = next.panX;
    state.panY = next.panY;
    pinchSession = { mid: nextMid, dist: nextDist };
    if (viewMode)
    {
      state.follow = false;
      ui.followToggle.checked = false;
    }
    scheduleViewportSend();
    requestRender();
  }

  function wantsPan(event)
  {
    return viewMode
      || state.tool === 'hand'
      || spaceDown
      || event.button === 1
      || event.buttons === 4;
  }

  function isDrawPointer(pointerId)
  {
    return !!(drawSession && drawSession.pointerId === pointerId);
  }

  function endDrawForPointer(pointerId, fromCancel)
  {
    if (!isDrawPointer(pointerId) || gesture !== 'draw')
    {
      return;
    }
    if (fromCancel)
    {
      syncDebug.pointerCancels += 1;
      const cancel = Geo.shouldCancelNascentStroke(
        drawSession.startedAt,
        performance.now(),
        drawSession.moved,
        state.current ? state.current.points.length : 0
      );
      // Palm rejection / OS cancel on a nascent mark should not leave a dot.
      // A longer intentional stroke is committed so ink is not lost.
      if (cancel)
      {
        syncDebug.droppedCancel += 1;
        cancelDraw();
      }
      else
      {
        finishDraw();
      }
    }
    else
    {
      finishDraw();
    }
    gesture = null;
  }

  function onPointerDown(event)
  {
    if (event.pointerType === 'mouse' && event.button !== 0 && event.button !== 1)
    {
      return;
    }
    try
    {
      canvas.setPointerCapture(event.pointerId);
    }
    catch (_err)
    {
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType });

    if (pointers.size >= 2)
    {
      // If we are already drawing with one finger/stylus, a second contact is
      // often a resting palm on Android — do not commit a 1–2 point fragment.
      if (drawSession && state.current)
      {
        const cancel = Geo.shouldCancelNascentStroke(
          drawSession.startedAt,
          performance.now(),
          drawSession.moved,
          state.current.points.length
        );
        if (cancel || state.current.points.length <= 3)
        {
          cancelDraw();
          gesture = null;
        }
        else
        {
          finishDraw();
          gesture = null;
        }
      }
      if (eraseSession)
      {
        finishErase();
      }
      endPan();
      ignoreDrawUntilUp = true;
      startPinch();
      event.preventDefault();
      return;
    }

    if (ignoreDrawUntilUp)
    {
      return;
    }

    if (wantsPan(event))
    {
      startPan(event);
      gesture = 'pan';
      event.preventDefault();
      return;
    }

    if (viewMode)
    {
      startPan(event);
      gesture = 'pan';
      return;
    }

    if (state.tool === 'erase')
    {
      eraseSession = { removed: [] };
      eraseAt(event);
      gesture = 'erase';
      event.preventDefault();
      return;
    }

    beginDraw(event);
    gesture = 'draw';
    event.preventDefault();
  }

  function onPointerMove(event)
  {
    if (!pointers.has(event.pointerId))
    {
      return;
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType });

    if (pointers.size >= 2 || gesture === 'pinch')
    {
      movePinch();
      event.preventDefault();
      return;
    }

    if (gesture === 'pan')
    {
      if (panSession && panSession.pointerId != null && panSession.pointerId !== event.pointerId)
      {
        return;
      }
      movePan(event);
      event.preventDefault();
      return;
    }
    if (gesture === 'erase')
    {
      eraseAt(event);
      event.preventDefault();
      return;
    }
    if (gesture === 'draw')
    {
      if (!isDrawPointer(event.pointerId))
      {
        return;
      }
      addDrawPoint(event);
      event.preventDefault();
    }
  }

  function onPointerUp(event)
  {
    if (!pointers.has(event.pointerId))
    {
      return;
    }
    pointers.delete(event.pointerId);

    if (gesture === 'pinch')
    {
      if (pointers.size >= 2)
      {
        startPinch();
      }
      else
      {
        pinchSession = null;
        gesture = null;
        if (pointers.size === 0)
        {
          ignoreDrawUntilUp = false;
        }
      }
      return;
    }

    if (gesture === 'draw')
    {
      endDrawForPointer(event.pointerId, false);
    }
    else if (gesture === 'erase')
    {
      finishErase();
      gesture = null;
    }
    else if (gesture === 'pan')
    {
      endPan();
      gesture = null;
    }
    else
    {
      gesture = null;
    }
    if (pointers.size === 0)
    {
      ignoreDrawUntilUp = false;
    }
  }

  function onPointerCancel(event)
  {
    if (!pointers.has(event.pointerId))
    {
      return;
    }
    pointers.delete(event.pointerId);

    if (gesture === 'pinch')
    {
      pinchSession = null;
      gesture = null;
      if (pointers.size === 0)
      {
        ignoreDrawUntilUp = false;
      }
      return;
    }

    if (gesture === 'draw')
    {
      endDrawForPointer(event.pointerId, true);
    }
    else if (gesture === 'erase')
    {
      finishErase();
      gesture = null;
    }
    else if (gesture === 'pan')
    {
      endPan();
      gesture = null;
    }
    else
    {
      gesture = null;
    }
    if (pointers.size === 0)
    {
      ignoreDrawUntilUp = false;
    }
  }

  function resetView()
  {
    state.scale = 1;
    state.panX = window.innerWidth / 2;
    state.panY = window.innerHeight / 2;
    if (viewMode)
    {
      state.follow = false;
      ui.followToggle.checked = false;
    }
    scheduleViewportSend();
    requestRender();
  }

  function fitAll()
  {
    const bounds = Geo.strokeBounds(state.strokes);
    if (!bounds)
    {
      resetView();
      return;
    }
    const fitted = Geo.fitBounds(bounds, window.innerWidth, window.innerHeight, 56);
    state.scale = fitted.scale;
    state.panX = fitted.panX;
    state.panY = fitted.panY;
    if (viewMode)
    {
      state.follow = false;
      ui.followToggle.checked = false;
    }
    scheduleViewportSend();
    requestRender();
  }

  function exportCanvas()
  {
    const bounds = Geo.strokeBounds(state.strokes);
    const pad = 48;
    let minX;
    let minY;
    let maxX;
    let maxY;
    if (bounds)
    {
      minX = bounds.minX - pad;
      minY = bounds.minY - pad;
      maxX = bounds.maxX + pad;
      maxY = bounds.maxY + pad;
    }
    else
    {
      const tl = Geo.screenToWorld(0, 0, state.panX, state.panY, state.scale);
      const br = Geo.screenToWorld(window.innerWidth, window.innerHeight, state.panX, state.panY, state.scale);
      minX = tl.x;
      minY = tl.y;
      maxX = br.x;
      maxY = br.y;
    }

    let worldW = Math.max(1, maxX - minX);
    let worldH = Math.max(1, maxY - minY);
    let scale = 2;
    const maxSide = 4096;
    if (worldW * scale > maxSide || worldH * scale > maxSide)
    {
      scale = Math.min(maxSide / worldW, maxSide / worldH);
    }

    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(worldW * scale));
    out.height = Math.max(1, Math.round(worldH * scale));
    const outCtx = out.getContext('2d');
    outCtx.fillStyle = BOARD;
    outCtx.fillRect(0, 0, out.width, out.height);
    outCtx.setTransform(scale, 0, 0, scale, -minX * scale, -minY * scale);
    if (state.grid)
    {
      const spacing = 32;
      const startX = Math.floor(minX / spacing) * spacing;
      const startY = Math.floor(minY / spacing) * spacing;
      outCtx.fillStyle = 'rgba(245, 245, 240, 0.16)';
      for (let x = startX; x <= maxX; x += spacing)
      {
        for (let y = startY; y <= maxY; y += spacing)
        {
          outCtx.beginPath();
          outCtx.arc(x, y, 1.1, 0, Math.PI * 2);
          outCtx.fill();
        }
      }
    }
    for (const stroke of state.strokes)
    {
      drawStroke(outCtx, stroke);
    }
    return out;
  }

  function canvasBlob(source)
  {
    return new Promise((resolve, reject) =>
    {
      source.toBlob((blob) =>
      {
        if (blob)
        {
          resolve(blob);
        }
        else
        {
          reject(new Error('png_failed'));
        }
      }, 'image/png');
    });
  }

  function downloadBlob(blob, name)
  {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function copyPng()
  {
    const blob = await canvasBlob(exportCanvas());
    try
    {
      if (!navigator.clipboard || !window.ClipboardItem)
      {
        throw new Error('clipboard_unavailable');
      }
      await navigator.clipboard.write([
        new ClipboardItem({ 'image/png': blob })
      ]);
      showToast('Скопировано в буфер');
    }
    catch (_err)
    {
      downloadBlob(blob, 'mel-' + state.room + '.png');
      showToast('Буфер недоступен, PNG скачан');
    }
  }

  async function downloadPng()
  {
    const blob = await canvasBlob(exportCanvas());
    downloadBlob(blob, 'mel-' + state.room + '.png');
    showToast('PNG сохранён');
  }

  async function copyMirror()
  {
    const query = new URLSearchParams();
    if (state.room !== DEFAULT_ROOM)
    {
      query.set('room', state.room);
    }
    query.set('view', '1');
    const url = location.origin + location.pathname + '?' + query.toString();
    try
    {
      await navigator.clipboard.writeText(url);
      showToast('Ссылка зеркала скопирована');
    }
    catch (_err)
    {
      showToast(url);
    }
  }

  function bindUi()
  {
    document.querySelectorAll('.swatch').forEach((button) =>
    {
      button.addEventListener('click', () =>
      {
        state.color = button.dataset.color;
        document.querySelectorAll('.swatch').forEach((item) => item.classList.toggle('active', item === button));
        setTool('draw');
      });
    });

    document.querySelectorAll('.width-btn').forEach((button) =>
    {
      button.addEventListener('click', () =>
      {
        state.width = Number(button.dataset.width);
        document.querySelectorAll('.width-btn').forEach((item) => item.classList.toggle('active', item === button));
        setTool('draw');
      });
    });

    ui.eraseBtn.addEventListener('click', () => setTool(state.tool === 'erase' ? 'draw' : 'erase'));
    ui.handBtn.addEventListener('click', () => setTool(state.tool === 'hand' ? 'draw' : 'hand'));
    ui.gridBtn.addEventListener('click', () =>
    {
      state.grid = !state.grid;
      ui.gridBtn.classList.toggle('active', state.grid);
      requestRender();
    });

    ui.undoBtn.addEventListener('click', (event) =>
    {
      event.preventDefault();
      performUndo();
    });
    ui.redoBtn.addEventListener('click', (event) =>
    {
      event.preventDefault();
      performRedo();
    });
    document.getElementById('clearBtn').addEventListener('click', () =>
    {
      ui.confirmClear.classList.remove('hidden');
    });
    document.getElementById('confirmClearNo').addEventListener('click', () =>
    {
      ui.confirmClear.classList.add('hidden');
    });
    document.getElementById('confirmClearYes').addEventListener('click', () =>
    {
      ui.confirmClear.classList.add('hidden');
      performClear();
    });

    document.getElementById('copyBtn').addEventListener('click', () =>
    {
      copyPng().catch(() => showToast('Не удалось скопировать'));
    });
    document.getElementById('pngBtn').addEventListener('click', () =>
    {
      downloadPng().catch(() => showToast('Не удалось сохранить PNG'));
    });
    document.getElementById('mirrorBtn').addEventListener('click', () =>
    {
      copyMirror();
    });

    document.getElementById('resetViewBtn').addEventListener('click', resetView);
    document.getElementById('fitAllBtn').addEventListener('click', fitAll);
    document.getElementById('viewerFitBtn').addEventListener('click', fitAll);

    ui.hideToolbarBtn.addEventListener('click', () =>
    {
      ui.toolbar.classList.add('hidden');
      ui.showToolbarBtn.classList.remove('hidden');
    });
    ui.showToolbarBtn.addEventListener('click', () =>
    {
      ui.toolbar.classList.remove('hidden');
      ui.showToolbarBtn.classList.add('hidden');
    });

    ui.followToggle.addEventListener('change', () =>
    {
      state.follow = ui.followToggle.checked;
      if (state.follow)
      {
        applyPresenterView();
      }
    });
  }

  function bindCanvas()
  {
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerCancel);
    canvas.addEventListener('lostpointercapture', onPointerCancel);
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());
    canvas.addEventListener('wheel', (event) =>
    {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.08 : 1 / 1.08;
      const next = Geo.zoomAt(state.panX, state.panY, state.scale, event.clientX, event.clientY, state.scale * factor);
      state.scale = next.scale;
      state.panX = next.panX;
      state.panY = next.panY;
      if (viewMode)
      {
        state.follow = false;
        ui.followToggle.checked = false;
      }
      scheduleViewportSend();
      requestRender();
    }, { passive: false });
  }

  function bindKeys()
  {
    window.addEventListener('keydown', (event) =>
    {
      if (event.code === 'Space')
      {
        spaceDown = true;
        event.preventDefault();
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z')
      {
        event.preventDefault();
        if (event.shiftKey)
        {
          performRedo();
        }
        else
        {
          performUndo();
        }
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y')
      {
        event.preventDefault();
        performRedo();
      }
    });
    window.addEventListener('keyup', (event) =>
    {
      if (event.code === 'Space')
      {
        spaceDown = false;
      }
    });
  }

  function setupMode()
  {
    if (viewMode)
    {
      document.body.classList.add('viewer');
      ui.toolbar.classList.add('hidden');
      ui.viewerBar.classList.remove('hidden');
      document.title = 'Мел — зеркало';
    }
  }

  window.MelBoard = {
    getState()
    {
      return {
        room: state.room,
        strokes: state.strokes,
        scale: state.scale,
        panX: state.panX,
        panY: state.panY,
        tool: state.tool,
        grid: state.grid,
        current: state.current,
        viewMode,
        follow: state.follow,
        connected: state.connected,
        pendingAcks: pendingAcks.size,
        strokePointCounts: state.strokes.map((stroke) => stroke.points.length)
      };
    },
    getSyncDebug()
    {
      return {
        ...syncDebug,
        pendingAcks: pendingAcks.size,
        outboundQueue: outboundQueue.length,
        strokePointCounts: state.strokes.map((stroke) => stroke.points.length)
      };
    },
    exportCanvas,
    fitAll,
    resetView
  };

  window.addEventListener('resize', resize);
  setupMode();
  bindUi();
  bindCanvas();
  bindKeys();
  resize();
  connect();
})();
