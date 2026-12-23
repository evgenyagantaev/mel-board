(function ()
{
  const Geo = window.MelGeometry;
  const COLORS = ['#f5f5f0', '#ffe066', '#66d9ff', '#ff7aa2'];
  const WIDTHS = [2.4, 4.6, 8.2];
  const BOARD = '#141916';
  const DEFAULT_ROOM = 'main';
  const META_POLL_MS = 1000;
  const MAX_EXPORT_EDGE = 2400;
  const STORAGE_KEY = 'mel-v2';
  const GRID_PREFS_KEY = 'mel-v2:grid-prefs-v2';
  const CLIENT_ID_KEY_BASE = 'mel-v2:client-id';
  const GRID_LINE = 'rgba(120, 170, 210, 0.28)';

  const canvas = document.getElementById('board');
  const ctx = canvas.getContext('2d', { alpha: false });
  const params = new URLSearchParams(location.search);
  const viewMode = params.get('view') === '1';
  // Edit vs view keys stay distinct so a mirror tab on the same browser does
  // not share the editor's senderId and ignore the tablet's «Отправить».
  const CLIENT_ID_KEY = CLIENT_ID_KEY_BASE + (viewMode ? ':view' : ':edit');

  // In-memory fallback when localStorage is unavailable (private mode quirks, etc.).
  let memoryClientId = '';

  function makeId()
  {
    if (window.crypto && crypto.randomUUID)
    {
      return crypto.randomUUID();
    }
    return 'id-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  // Stable per browser/device (and mode) so own «Отправить» snapshots are still
  // recognized after a page reload (server meta.senderId must match this id).
  function resolveClientId()
  {
    try
    {
      const existing = localStorage.getItem(CLIENT_ID_KEY);
      if (existing && typeof existing === 'string' && existing.length > 0)
      {
        memoryClientId = existing.slice(0, 64);
        return memoryClientId;
      }
    }
    catch (_err)
    {
      if (memoryClientId)
      {
        return memoryClientId;
      }
    }
    const id = String(makeId()).slice(0, 64);
    memoryClientId = id;
    try
    {
      localStorage.setItem(CLIENT_ID_KEY, id);
    }
    catch (_err)
    {
    }
    return id;
  }

  const state = {
    room: ensureRoom(),
    clientId: resolveClientId(),
    strokes: [],
    current: null,
    tool: 'draw',
    color: COLORS[0],
    width: WIDTHS[1],
    grid: true,
    gridPercent: Geo.GRID_PERCENT_DEFAULT,
    scale: 1,
    panX: 0,
    panY: 0,
    connected: false,
    localEditVersion: 0,
    lastUploadedEditVersion: -1,
    lastSeenRemoteVersion: 0,
    lastOwnSentVersion: 0,
    remoteImage: null,
    remoteMeta: null,
    pointerDown: false,
    uploading: false,
    lastSentViewKey: ''
  };

  let undoStack = [];
  let redoStack = [];
  let dpr = 1;
  let renderQueued = false;
  let toastTimer = 0;
  let sendFeedbackTimer = 0;
  let pollTimer = 0;
  let eventSource = null;
  let drawSession = null;
  let eraseSession = null;
  let panSession = null;
  let pinchSession = null;
  let gesture = null;
  let spaceDown = false;
  let ignoreDrawUntilUp = false;
  let toolBeforeHand = 'draw';
  let ownUploadInFlight = false;
  let remoteApplyEpoch = 0;
  const pointers = new Map();

  const ui = {
    toolbar: document.getElementById('toolbar'),
    showToolbarBtn: document.getElementById('showToolbarBtn'),
    hideToolbarBtn: document.getElementById('hideToolbarBtn'),
    zoomLabel: document.getElementById('zoomLabel'),
    statusChip: document.getElementById('statusChip'),
    topActions: document.getElementById('topActions'),
    viewerBar: document.getElementById('viewerBar'),
    followToggle: document.getElementById('followToggle'),
    toast: document.getElementById('toast'),
    confirmClear: document.getElementById('confirmClear'),
    eraseBtn: document.getElementById('eraseBtn'),
    handBtn: document.getElementById('handBtn'),
    gridBtn: document.getElementById('gridBtn'),
    gridSizeGroup: document.getElementById('gridSizeGroup'),
    gridSmallerBtn: document.getElementById('gridSmallerBtn'),
    gridBiggerBtn: document.getElementById('gridBiggerBtn'),
    gridSizeLabel: document.getElementById('gridSizeLabel'),
    undoBtn: document.getElementById('undoBtn'),
    redoBtn: document.getElementById('redoBtn'),
    sendBtn: document.getElementById('sendBtn'),
    sendBtnLabel: document.getElementById('sendBtnLabel'),
    sendDirtyDot: document.getElementById('sendDirtyDot'),
    shareBtn: document.getElementById('shareBtn')
  };

  function ensureRoom()
  {
    const existing = (params.get('room') || '').toLowerCase();
    if (/^[a-z0-9]{4,12}$/.test(existing))
    {
      return existing;
    }
    if (params.has('room'))
    {
      showToast('Некорректный room — открыта main');
    }
    const query = new URLSearchParams(location.search);
    query.delete('room');
    if (viewMode)
    {
      query.set('view', '1');
    }
    const q = query.toString();
    history.replaceState(null, '', location.pathname + (q ? '?' + q : ''));
    return DEFAULT_ROOM;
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

  function syncHistoryButtons()
  {
    ui.undoBtn.disabled = undoStack.length === 0;
    ui.redoBtn.disabled = redoStack.length === 0;
  }

  function viewKey()
  {
    // Framing only — grid is a local view aid and must not dirty «Отправить».
    return [
      Math.round(state.scale * 1000) / 1000,
      Math.round(state.panX),
      Math.round(state.panY)
    ].join('|');
  }

  function isDirty()
  {
    return state.localEditVersion !== state.lastUploadedEditVersion
      || viewKey() !== state.lastSentViewKey;
  }

  function updateSendButton()
  {
    if (!ui.sendBtn || viewMode)
    {
      return;
    }
    if (!state.uploading && !ui.sendBtn.classList.contains('sent'))
    {
      ui.sendBtnLabel.textContent = 'Отправить';
    }
    ui.sendDirtyDot.classList.toggle('hidden', !isDirty() || state.uploading);
  }

  function markLocalEdit()
  {
    state.localEditVersion += 1;
    persistLocal();
    syncHistoryButtons();
    updateSendButton();
  }

  function markViewChanged()
  {
    persistLocal();
    updateSendButton();
  }

  function storageKey()
  {
    return STORAGE_KEY + ':' + state.room + (viewMode ? ':view' : ':edit');
  }

  function gridWorldSize()
  {
    return Geo.gridSizeFromPercent(state.gridPercent);
  }

  function persistGridPrefs()
  {
    try
    {
      // Only remember percent — grid is always on at each page load.
      localStorage.setItem(GRID_PREFS_KEY, JSON.stringify({
        gridPercent: state.gridPercent
      }));
    }
    catch (_err)
    {
    }
  }

  function restoreGridPrefs()
  {
    state.grid = true;
    state.gridPercent = Geo.GRID_PERCENT_DEFAULT;
    try
    {
      const raw = localStorage.getItem(GRID_PREFS_KEY);
      if (!raw)
      {
        return;
      }
      const data = JSON.parse(raw);
      if (data.gridPercent != null)
      {
        state.gridPercent = Geo.clampGridPercent(data.gridPercent);
      }
    }
    catch (_err)
    {
    }
  }

  function updateGridUi()
  {
    ui.gridBtn.classList.toggle('active', state.grid);
    if (ui.gridSizeGroup)
    {
      ui.gridSizeGroup.classList.toggle('hidden', !state.grid);
    }
    if (ui.gridSizeLabel)
    {
      ui.gridSizeLabel.textContent = state.gridPercent + '%';
    }
    if (ui.gridSmallerBtn)
    {
      ui.gridSmallerBtn.disabled = state.gridPercent <= Geo.GRID_PERCENT_MIN;
    }
    if (ui.gridBiggerBtn)
    {
      ui.gridBiggerBtn.disabled = state.gridPercent >= Geo.GRID_PERCENT_MAX;
    }
  }

  function setGridEnabled(on)
  {
    state.grid = !!on;
    updateGridUi();
    requestRender();
  }

  function setGridPercent(percent)
  {
    const next = Geo.clampGridPercent(percent);
    if (next === state.gridPercent)
    {
      updateGridUi();
      return;
    }
    state.gridPercent = next;
    persistGridPrefs();
    updateGridUi();
    requestRender();
  }

  function persistLocal()
  {
    try
    {
      const payload = {
        strokes: state.strokes,
        undoStack,
        redoStack,
        localEditVersion: state.localEditVersion,
        lastUploadedEditVersion: state.lastUploadedEditVersion,
        lastSentViewKey: state.lastSentViewKey,
        scale: state.scale,
        panX: state.panX,
        panY: state.panY
      };
      localStorage.setItem(storageKey(), JSON.stringify(payload));
    }
    catch (_err)
    {
    }
  }

  function restoreLocal()
  {
    try
    {
      const raw = localStorage.getItem(storageKey());
      if (!raw)
      {
        return;
      }
      const data = JSON.parse(raw);
      if (Array.isArray(data.strokes))
      {
        state.strokes = data.strokes;
      }
      if (Array.isArray(data.undoStack))
      {
        undoStack = data.undoStack;
      }
      if (Array.isArray(data.redoStack))
      {
        redoStack = data.redoStack;
      }
      if (typeof data.localEditVersion === 'number')
      {
        state.localEditVersion = data.localEditVersion;
      }
      if (typeof data.lastUploadedEditVersion === 'number')
      {
        state.lastUploadedEditVersion = data.lastUploadedEditVersion;
      }
      if (typeof data.lastSentViewKey === 'string')
      {
        state.lastSentViewKey = data.lastSentViewKey;
      }
      if (typeof data.scale === 'number')
      {
        state.scale = data.scale;
      }
      if (typeof data.panX === 'number')
      {
        state.panX = data.panX;
      }
      if (typeof data.panY === 'number')
      {
        state.panY = data.panY;
      }
    }
    catch (_err)
    {
    }
  }

  function worldFromEvent(event)
  {
    return Geo.screenToWorld(event.clientX, event.clientY, state.panX, state.panY, state.scale);
  }

  function resize()
  {
    dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    canvas.width = Math.floor(window.innerWidth * dpr);
    canvas.height = Math.floor(window.innerHeight * dpr);
    canvas.style.width = window.innerWidth + 'px';
    canvas.style.height = window.innerHeight + 'px';
    if (state.panX === 0 && state.panY === 0 && state.scale === 1 && state.strokes.length === 0 && !state.remoteImage)
    {
      state.panX = window.innerWidth / 2;
      state.panY = window.innerHeight / 2;
    }
    requestRender();
  }

  function drawStroke(target, stroke, scaleBoost)
  {
    const points = stroke.points || [];
    if (!points.length)
    {
      return;
    }
    const worldWidth = (stroke.width || WIDTHS[1]) * (scaleBoost || 1);
    // Keep a subtle ~0.6px screen floor so chalk stays visible at 2–10% zoom.
    const minWorld = 0.6 / Math.max(state.scale, 1e-6);
    target.strokeStyle = stroke.color || COLORS[0];
    target.lineWidth = Math.max(worldWidth, minWorld);
    target.lineCap = 'round';
    target.lineJoin = 'round';
    target.beginPath();
    target.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++)
    {
      target.lineTo(points[i].x, points[i].y);
    }
    if (points.length === 1)
    {
      target.lineTo(points[0].x + 0.01, points[0].y);
    }
    target.stroke();
  }

  // World-space lattice (cell = gridSize). Zoom/pan lock grid to the drawing;
  // at low zoom draw every 2^n-th line so on-screen spacing stays >= ~8px.
  function paintWorldGrid(target)
  {
    const cell = gridWorldSize();
    const step = Geo.gridRenderStep(cell, state.scale, 8);
    const viewW = window.innerWidth;
    const viewH = window.innerHeight;
    const tl = Geo.screenToWorld(0, 0, state.panX, state.panY, state.scale);
    const br = Geo.screenToWorld(viewW, viewH, state.panX, state.panY, state.scale);
    const startX = Math.floor(tl.x / step) * step;
    const startY = Math.floor(tl.y / step) * step;
    const endX = br.x + step;
    const endY = br.y + step;
    target.save();
    target.setTransform(dpr, 0, 0, dpr, 0, 0);
    target.strokeStyle = GRID_LINE;
    target.lineWidth = 1;
    target.beginPath();
    for (let x = startX; x <= endX; x += step)
    {
      const sx = Math.round(x * state.scale + state.panX) + 0.5;
      target.moveTo(sx, 0);
      target.lineTo(sx, viewH);
    }
    for (let y = startY; y <= endY; y += step)
    {
      const sy = Math.round(y * state.scale + state.panY) + 0.5;
      target.moveTo(0, sy);
      target.lineTo(viewW, sy);
    }
    target.stroke();
    target.restore();
  }

  function paint()
  {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = BOARD;
    ctx.fillRect(0, 0, window.innerWidth, window.innerHeight);

    ctx.save();
    ctx.translate(state.panX, state.panY);
    ctx.scale(state.scale, state.scale);
    if (state.remoteImage)
    {
      const img = state.remoteImage;
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (w > 0 && h > 0)
      {
        ctx.drawImage(img, -w / 2, -h / 2, w, h);
      }
    }
    ctx.restore();

    if (state.grid)
    {
      paintWorldGrid(ctx);
    }

    ctx.save();
    ctx.translate(state.panX, state.panY);
    ctx.scale(state.scale, state.scale);
    for (const stroke of state.strokes)
    {
      drawStroke(ctx, stroke);
    }
    if (state.current)
    {
      drawStroke(ctx, state.current);
    }
    ctx.restore();
    ui.zoomLabel.textContent = Geo.formatZoomPercent(state.scale);
  }

  function requestRender()
  {
    if (renderQueued)
    {
      return;
    }
    renderQueued = true;
    requestAnimationFrame(() =>
    {
      renderQueued = false;
      paint();
    });
  }

  function compositeBounds()
  {
    const strokeBound = Geo.strokeBounds(state.strokes.concat(state.current ? [state.current] : []));
    if (!state.remoteImage)
    {
      return strokeBound;
    }
    const img = state.remoteImage;
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    const remote = { minX: -w / 2, minY: -h / 2, maxX: w / 2, maxY: h / 2 };
    if (!strokeBound)
    {
      return remote;
    }
    return {
      minX: Math.min(strokeBound.minX, remote.minX),
      minY: Math.min(strokeBound.minY, remote.minY),
      maxX: Math.max(strokeBound.maxX, remote.maxX),
      maxY: Math.max(strokeBound.maxY, remote.maxY)
    };
  }

  function paintWorld(target)
  {
    // No grid here — local view aid only; never baked into send / PNG / copy.
    if (state.remoteImage)
    {
      const img = state.remoteImage;
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (w > 0 && h > 0)
      {
        target.drawImage(img, -w / 2, -h / 2, w, h);
      }
    }
    for (const stroke of state.strokes)
    {
      drawStroke(target, stroke);
    }
    if (state.current)
    {
      drawStroke(target, state.current);
    }
  }

  // Full-board export for Copy / PNG download (fits content).
  function renderBoardExportBlob()
  {
    const bounds = compositeBounds();
    const pad = 48;
    if (!bounds)
    {
      return Promise.resolve({ empty: true, blob: null, width: 0, height: 0, mode: 'board' });
    }
    const minX = bounds.minX - pad;
    const minY = bounds.minY - pad;
    const maxX = bounds.maxX + pad;
    const maxY = bounds.maxY + pad;
    let worldW = Math.max(1, maxX - minX);
    let worldH = Math.max(1, maxY - minY);
    let scale = 2;
    if (worldW * scale > MAX_EXPORT_EDGE || worldH * scale > MAX_EXPORT_EDGE)
    {
      scale = Math.min(MAX_EXPORT_EDGE / worldW, MAX_EXPORT_EDGE / worldH);
    }
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(worldW * scale));
    out.height = Math.max(1, Math.round(worldH * scale));
    const outCtx = out.getContext('2d');
    outCtx.fillStyle = BOARD;
    outCtx.fillRect(0, 0, out.width, out.height);
    outCtx.setTransform(scale, 0, 0, scale, -minX * scale, -minY * scale);
    paintWorld(outCtx);
    return new Promise((resolve) =>
    {
      out.toBlob((blob) =>
      {
        resolve({
          empty: false,
          blob,
          width: out.width,
          height: out.height,
          mode: 'board'
        });
      }, 'image/png');
    });
  }

  // WYSIWYG: exactly the current on-screen viewport (zoom + pan).
  function renderViewportBlob()
  {
    const viewW = Math.max(1, window.innerWidth);
    const viewH = Math.max(1, window.innerHeight);
    const longEdge = Math.max(viewW, viewH);
    const pixelScale = Math.min(
      MAX_EXPORT_EDGE / longEdge,
      Math.max(2, Math.min(3, window.devicePixelRatio || 1))
    );
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(viewW * pixelScale));
    out.height = Math.max(1, Math.round(viewH * pixelScale));
    const outCtx = out.getContext('2d');
    outCtx.setTransform(pixelScale, 0, 0, pixelScale, 0, 0);
    outCtx.fillStyle = BOARD;
    outCtx.fillRect(0, 0, viewW, viewH);
    outCtx.save();
    outCtx.translate(state.panX, state.panY);
    outCtx.scale(state.scale, state.scale);
    paintWorld(outCtx);
    outCtx.restore();
    const boardEmpty = state.strokes.length === 0 && !state.remoteImage && !state.current;
    return new Promise((resolve) =>
    {
      out.toBlob((blob) =>
      {
        resolve({
          empty: boardEmpty,
          blob,
          width: out.width,
          height: out.height,
          mode: 'viewport',
          viewKey: viewKey()
        });
      }, 'image/png');
    });
  }

  function noteOwnSentVersion(version)
  {
    if (typeof version !== 'number' || version <= 0)
    {
      return;
    }
    state.lastOwnSentVersion = Math.max(state.lastOwnSentVersion, version);
    state.lastSeenRemoteVersion = Math.max(state.lastSeenRemoteVersion, version);
  }

  function isOwnSnapshot(meta)
  {
    if (!meta)
    {
      return false;
    }
    if (meta.senderId && meta.senderId === state.clientId)
    {
      return true;
    }
    if (typeof meta.version === 'number' && meta.version > 0 && meta.version <= state.lastOwnSentVersion)
    {
      return true;
    }
    // SSE can beat the PUT response: while our upload is in flight, ignore
    // anonymous/own events so we never paint our own send onto the background.
    if (ownUploadInFlight && (!meta.senderId || meta.senderId === state.clientId))
    {
      return true;
    }
    return false;
  }

  async function sendViewportSnapshot()
  {
    if (viewMode || state.uploading)
    {
      return { ok: false, reason: 'busy' };
    }
    const editVersion = state.localEditVersion;
    const sentView = viewKey();
    state.uploading = true;
    ownUploadInFlight = true;
    ui.sendBtn.disabled = true;
    ui.sendBtn.classList.add('sending');
    ui.sendBtn.classList.remove('sent');
    ui.sendBtnLabel.textContent = 'Отправка…';
    updateSendButton();
    try
    {
      const boardEmpty = state.strokes.length === 0 && !state.remoteImage;
      let body = new Uint8Array(0);
      let width = 0;
      let height = 0;
      let empty = boardEmpty;
      if (!boardEmpty)
      {
        const shot = await renderViewportBlob();
        if (!shot.blob)
        {
          throw new Error('render_failed');
        }
        body = await shot.blob.arrayBuffer();
        width = shot.width;
        height = shot.height;
        empty = false;
      }
      const res = await fetch('/api/snapshot?room=' + encodeURIComponent(state.room), {
        method: 'PUT',
        headers: {
          'Content-Type': empty ? 'application/octet-stream' : 'image/png',
          'X-Client-Id': state.clientId,
          'X-Board-Width': String(width),
          'X-Board-Height': String(height),
          'X-Empty': empty ? '1' : '0'
        },
        body: empty ? new Uint8Array(0) : body
      });
      if (!res.ok)
      {
        throw new Error('upload_' + res.status);
      }
      const data = await res.json();
      state.lastUploadedEditVersion = editVersion;
      state.lastSentViewKey = sentView;
      if (data && typeof data.version === 'number')
      {
        noteOwnSentVersion(data.version);
      }
      persistLocal();
      setStatus('на связи', true);
      ui.sendBtn.classList.remove('sending');
      ui.sendBtn.classList.add('sent');
      ui.sendBtnLabel.textContent = 'Отправлено';
      clearTimeout(sendFeedbackTimer);
      sendFeedbackTimer = setTimeout(() =>
      {
        ui.sendBtn.classList.remove('sent');
        ui.sendBtnLabel.textContent = 'Отправить';
        updateSendButton();
      }, 1600);
      return { ok: true, version: data && data.version, empty, width, height };
    }
    catch (_err)
    {
      setStatus('нет связи', false);
      ui.sendBtn.classList.remove('sending');
      ui.sendBtnLabel.textContent = 'Отправить';
      showToast('Не удалось отправить');
      return { ok: false, reason: 'network' };
    }
    finally
    {
      ownUploadInFlight = false;
      state.uploading = false;
      ui.sendBtn.disabled = false;
      updateSendButton();
    }
  }

  async function applyRemoteMeta(meta, force)
  {
    if (!meta || typeof meta.version !== 'number')
    {
      return;
    }
    if (!force && isOwnSnapshot(meta))
    {
      if (meta.senderId === state.clientId || meta.version <= state.lastOwnSentVersion || ownUploadInFlight)
      {
        noteOwnSentVersion(meta.version);
      }
      return;
    }
    if (!force && meta.version <= state.lastSeenRemoteVersion)
    {
      return;
    }
    const epoch = ++remoteApplyEpoch;
    const applyVersion = meta.version;
    const applySender = meta.senderId || '';
    state.lastSeenRemoteVersion = Math.max(state.lastSeenRemoteVersion, applyVersion);
    state.remoteMeta = meta;
    state.connected = true;
    setStatus('на связи', true);
    if (meta.empty)
    {
      if (epoch === remoteApplyEpoch)
      {
        state.remoteImage = null;
        requestRender();
      }
      return;
    }
    try
    {
      const res = await fetch(
        '/api/snapshot/image?room=' + encodeURIComponent(state.room) + '&v=' + encodeURIComponent(applyVersion),
        { cache: 'no-store' }
      );
      if (epoch !== remoteApplyEpoch)
      {
        return;
      }
      if (applySender === state.clientId || applyVersion <= state.lastOwnSentVersion)
      {
        return;
      }
      if (res.status === 204)
      {
        state.remoteImage = null;
        requestRender();
        return;
      }
      if (!res.ok)
      {
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const img = new Image();
      await new Promise((resolve, reject) =>
      {
        img.onload = resolve;
        img.onerror = reject;
        img.src = url;
      });
      if (epoch !== remoteApplyEpoch
        || applySender === state.clientId
        || applyVersion <= state.lastOwnSentVersion)
      {
        URL.revokeObjectURL(url);
        return;
      }
      if (state.remoteImage && state.remoteImage._objectUrl)
      {
        URL.revokeObjectURL(state.remoteImage._objectUrl);
      }
      img._objectUrl = url;
      state.remoteImage = img;
      requestRender();
    }
    catch (_err)
    {
    }
  }

  async function pollMeta()
  {
    try
    {
      const res = await fetch('/api/snapshot/meta?room=' + encodeURIComponent(state.room), { cache: 'no-store' });
      if (!res.ok)
      {
        setStatus('нет связи', false);
        return;
      }
      const meta = await res.json();
      state.connected = true;
      setStatus('на связи', true);
      await applyRemoteMeta(meta, false);
    }
    catch (_err)
    {
      setStatus('нет связи', false);
    }
  }

  function connectSse()
  {
    if (eventSource)
    {
      try
      {
        eventSource.close();
      }
      catch (_err)
      {
      }
    }
    const url = '/api/stream?room=' + encodeURIComponent(state.room)
      + '&client=' + encodeURIComponent(state.clientId);
    const source = new EventSource(url);
    eventSource = source;
    source.onmessage = (event) =>
    {
      try
      {
        const message = JSON.parse(event.data);
        if (message.type === 'snapshot-updated' || message.type === 'snapshot-meta')
        {
          applyRemoteMeta(message, false);
        }
        else if (message.type === 'hello')
        {
          state.connected = true;
          setStatus('на связи', true);
        }
      }
      catch (_err)
      {
      }
    };
    source.onerror = () =>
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
      }
    };
  }

  function beginDraw(event)
  {
    const point = worldFromEvent(event);
    state.current = {
      id: makeId(),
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
    requestRender();
  }

  function finishDraw()
  {
    if (!state.current)
    {
      drawSession = null;
      return;
    }
    const stroke = state.current;
    state.current = null;
    drawSession = null;
    undoStack.push({ type: 'add', stroke });
    if (undoStack.length > 80)
    {
      undoStack.shift();
    }
    redoStack = [];
    state.strokes.push(stroke);
    markLocalEdit();
    requestRender();
  }

  function cancelDraw()
  {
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
    if (!hit.length)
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
    const removed = eraseSession.removed.slice();
    eraseSession = null;
    if (!removed.length)
    {
      return;
    }
    undoStack.push({ type: 'erase', strokes: removed });
    redoStack = [];
    markLocalEdit();
  }

  function performUndo()
  {
    if (viewMode || state.current)
    {
      if (state.current)
      {
        cancelDraw();
      }
      if (viewMode)
      {
        return;
      }
    }
    const op = undoStack.pop();
    if (!op)
    {
      syncHistoryButtons();
      return;
    }
    if (op.type === 'add')
    {
      state.strokes = state.strokes.filter((stroke) => stroke.id !== op.stroke.id);
    }
    else if (op.type === 'erase')
    {
      state.strokes = state.strokes.concat(op.strokes || []);
    }
    else if (op.type === 'clear')
    {
      state.strokes = (op.strokes || []).slice();
      if (op.remoteImage)
      {
        state.remoteImage = op.remoteImage;
      }
    }
    redoStack.push(op);
    markLocalEdit();
    requestRender();
  }

  function performRedo()
  {
    if (viewMode)
    {
      return;
    }
    const op = redoStack.pop();
    if (!op)
    {
      syncHistoryButtons();
      return;
    }
    if (op.type === 'add')
    {
      state.strokes.push(op.stroke);
    }
    else if (op.type === 'erase')
    {
      const ids = new Set((op.strokes || []).map((stroke) => stroke.id));
      state.strokes = state.strokes.filter((stroke) => !ids.has(stroke.id));
    }
    else if (op.type === 'clear')
    {
      state.strokes = [];
      state.remoteImage = null;
    }
    undoStack.push(op);
    markLocalEdit();
    requestRender();
  }

  function performClear()
  {
    if (viewMode)
    {
      return;
    }
    const previous = state.strokes.slice();
    const previousRemote = state.remoteImage;
    undoStack.push({ type: 'clear', strokes: previous, remoteImage: previousRemote });
    redoStack = [];
    state.strokes = [];
    state.remoteImage = null;
    markLocalEdit();
    requestRender();
  }

  function setTool(tool)
  {
    if (tool === 'hand' && state.tool !== 'hand')
    {
      toolBeforeHand = state.tool === 'erase' ? 'erase' : 'draw';
    }
    state.tool = tool;
    ui.eraseBtn.classList.toggle('active', tool === 'erase');
    if (ui.handBtn)
    {
      ui.handBtn.classList.toggle('active', tool === 'hand');
      ui.handBtn.setAttribute('aria-pressed', tool === 'hand' ? 'true' : 'false');
    }
    document.body.classList.toggle('hand-mode', tool === 'hand');
  }

  function toggleHandTool()
  {
    if (state.tool === 'hand')
    {
      setTool(toolBeforeHand === 'erase' ? 'erase' : 'draw');
    }
    else
    {
      setTool('hand');
    }
  }

  function downloadPngBlob(blob, filename)
  {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'mel.png';
    a.click();
    URL.revokeObjectURL(url);
  }

  async function shareViewportPng()
  {
    if (viewMode)
    {
      return;
    }
    const shot = await renderViewportBlob();
    if (shot.empty || !shot.blob)
    {
      showToast('Доска пуста');
      return;
    }
    const file = new File([shot.blob], 'mel.png', { type: 'image/png' });
    try
    {
      if (navigator.canShare && navigator.canShare({ files: [file] }) && navigator.share)
      {
        await navigator.share({ files: [file], title: 'Мел' });
        return;
      }
    }
    catch (err)
    {
      if (err && err.name === 'AbortError')
      {
        return;
      }
      // Fall through to download when share fails for other reasons.
    }
    downloadPngBlob(shot.blob, 'mel.png');
    showToast('PNG сохранён');
  }

  function resetView()
  {
    state.scale = 1;
    state.panX = window.innerWidth / 2;
    state.panY = window.innerHeight / 2;
    markViewChanged();
    requestRender();
  }

  function fitAll()
  {
    const bounds = compositeBounds();
    if (!bounds)
    {
      resetView();
      return;
    }
    const fitted = Geo.fitBounds(bounds, window.innerWidth, window.innerHeight, 56);
    state.scale = fitted.scale;
    state.panX = fitted.panX;
    state.panY = fitted.panY;
    markViewChanged();
    requestRender();
  }

  async function exportPng(download)
  {
    const shot = await renderBoardExportBlob();
    if (shot.empty || !shot.blob)
    {
      showToast('Доска пуста');
      return;
    }
    if (download)
    {
      const url = URL.createObjectURL(shot.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'mel-' + state.room + '.png';
      a.click();
      URL.revokeObjectURL(url);
      return;
    }
    try
    {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': shot.blob })]);
      showToast('PNG в буфере');
    }
    catch (_err)
    {
      showToast('Не удалось скопировать');
    }
  }

  function mirrorLink()
  {
    const url = location.origin + '/?room=' + encodeURIComponent(state.room) + '&view=1';
    if (navigator.clipboard && navigator.clipboard.writeText)
    {
      navigator.clipboard.writeText(url).then(() => showToast('Ссылка зеркала скопирована')).catch(() => showToast(url));
    }
    else
    {
      showToast(url);
    }
  }

  function wantsPan(event)
  {
    return viewMode
      || state.tool === 'hand'
      || spaceDown
      || event.button === 1
      || event.buttons === 4;
  }

  function startPan(event)
  {
    panSession = { x: event.clientX, y: event.clientY, panX: state.panX, panY: state.panY };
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
    requestRender();
  }

  function endPan()
  {
    panSession = null;
    document.body.classList.remove('panning');
    markViewChanged();
  }

  function startPinch()
  {
    const pts = [...pointers.values()];
    if (pts.length < 2)
    {
      return;
    }
    pinchSession = {
      mid: Geo.midpoint(pts[0], pts[1]),
      dist: Geo.distance(pts[0], pts[1])
    };
    gesture = 'pinch';
  }

  function movePinch()
  {
    if (!pinchSession)
    {
      return;
    }
    const pts = [...pointers.values()];
    if (pts.length < 2)
    {
      return;
    }
    const nextMid = Geo.midpoint(pts[0], pts[1]);
    const nextDist = Geo.distance(pts[0], pts[1]);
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
    requestRender();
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
    state.pointerDown = true;

    if (pointers.size >= 2)
    {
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
        }
        else
        {
          finishDraw();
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

    if (ignoreDrawUntilUp || viewMode || wantsPan(event))
    {
      gesture = 'pan';
      startPan(event);
      return;
    }

    if (state.tool === 'erase')
    {
      gesture = 'erase';
      eraseSession = { removed: [] };
      eraseAt(event);
      return;
    }

    gesture = 'draw';
    beginDraw(event);
  }

  function onPointerMove(event)
  {
    if (!pointers.has(event.pointerId))
    {
      return;
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType });
    if (gesture === 'pinch')
    {
      movePinch();
      return;
    }
    if (gesture === 'pan')
    {
      movePan(event);
      return;
    }
    if (gesture === 'erase')
    {
      eraseAt(event);
      return;
    }
    if (gesture === 'draw')
    {
      addDrawPoint(event);
    }
  }

  function onPointerUp(event)
  {
    pointers.delete(event.pointerId);
    if (pointers.size < 2 && gesture === 'pinch')
    {
      gesture = null;
      pinchSession = null;
      markViewChanged();
    }
    if (gesture === 'pan' && (!panSession || pointers.size === 0))
    {
      endPan();
      gesture = null;
    }
    if (gesture === 'erase' && pointers.size === 0)
    {
      finishErase();
      gesture = null;
    }
    if (gesture === 'draw' && drawSession && drawSession.pointerId === event.pointerId)
    {
      finishDraw();
      gesture = null;
    }
    if (pointers.size === 0)
    {
      state.pointerDown = false;
      ignoreDrawUntilUp = false;
    }
  }

  function onPointerCancel(event)
  {
    if (drawSession && drawSession.pointerId === event.pointerId)
    {
      const cancel = Geo.shouldCancelNascentStroke(
        drawSession.startedAt,
        performance.now(),
        drawSession.moved,
        state.current ? state.current.points.length : 0
      );
      if (cancel)
      {
        cancelDraw();
      }
      else
      {
        finishDraw();
      }
    }
    onPointerUp(event);
  }

  function onWheel(event)
  {
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.08 : 1 / 1.08;
    const next = Geo.zoomAt(state.panX, state.panY, state.scale, event.clientX, event.clientY, state.scale * factor);
    state.scale = next.scale;
    state.panX = next.panX;
    state.panY = next.panY;
    markViewChanged();
    requestRender();
  }

  function setupUi()
  {
    document.querySelectorAll('.swatch').forEach((btn) =>
    {
      btn.addEventListener('click', () =>
      {
        state.color = btn.getAttribute('data-color');
        document.querySelectorAll('.swatch').forEach((el) => el.classList.toggle('active', el === btn));
        setTool('draw');
      });
    });
    document.querySelectorAll('.width-btn').forEach((btn) =>
    {
      btn.addEventListener('click', () =>
      {
        state.width = Number(btn.getAttribute('data-width'));
        document.querySelectorAll('.width-btn').forEach((el) => el.classList.toggle('active', el === btn));
        setTool('draw');
      });
    });
    ui.eraseBtn.addEventListener('click', () => setTool(state.tool === 'erase' ? 'draw' : 'erase'));
    if (ui.handBtn)
    {
      ui.handBtn.addEventListener('click', toggleHandTool);
    }
    ui.gridBtn.addEventListener('click', () =>
    {
      setGridEnabled(!state.grid);
    });
    if (ui.gridSmallerBtn)
    {
      ui.gridSmallerBtn.addEventListener('click', () =>
      {
        setGridPercent(state.gridPercent - Geo.GRID_PERCENT_STEP);
      });
    }
    if (ui.gridBiggerBtn)
    {
      ui.gridBiggerBtn.addEventListener('click', () =>
      {
        setGridPercent(state.gridPercent + Geo.GRID_PERCENT_STEP);
      });
    }
    ui.undoBtn.addEventListener('click', performUndo);
    ui.redoBtn.addEventListener('click', performRedo);
    document.getElementById('clearBtn').addEventListener('click', () => ui.confirmClear.classList.remove('hidden'));
    document.getElementById('confirmClearNo').addEventListener('click', () => ui.confirmClear.classList.add('hidden'));
    document.getElementById('confirmClearYes').addEventListener('click', () =>
    {
      ui.confirmClear.classList.add('hidden');
      performClear();
    });
    ui.sendBtn.addEventListener('click', () =>
    {
      sendViewportSnapshot();
    });
    if (ui.shareBtn)
    {
      ui.shareBtn.addEventListener('click', () =>
      {
        shareViewportPng();
      });
    }
    document.getElementById('copyBtn').addEventListener('click', () => exportPng(false));
    document.getElementById('pngBtn').addEventListener('click', () => exportPng(true));
    document.getElementById('mirrorBtn').addEventListener('click', mirrorLink);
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
  }

  function setupMode()
  {
    if (viewMode)
    {
      document.body.classList.add('viewer');
      ui.toolbar.classList.add('hidden');
      if (ui.topActions)
      {
        ui.topActions.classList.add('hidden');
      }
      ui.viewerBar.classList.remove('hidden');
      document.title = 'Мел — зеркало';
    }
  }

  function bindCanvas()
  {
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerCancel);
    canvas.addEventListener('lostpointercapture', onPointerCancel);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', (event) =>
    {
      if (event.code === 'Space')
      {
        spaceDown = true;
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
    window.addEventListener('resize', resize);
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
        gridPercent: state.gridPercent,
        gridSize: gridWorldSize(),
        current: state.current,
        viewMode,
        connected: state.connected,
        localEditVersion: state.localEditVersion,
        lastUploadedEditVersion: state.lastUploadedEditVersion,
        lastSeenRemoteVersion: state.lastSeenRemoteVersion,
        lastOwnSentVersion: state.lastOwnSentVersion,
        lastSentViewKey: state.lastSentViewKey,
        dirty: isDirty(),
        pointerDown: state.pointerDown,
        uploading: state.uploading,
        hasRemoteImage: !!state.remoteImage,
        undoCount: undoStack.length,
        redoCount: redoStack.length,
        clientId: state.clientId,
        autoUpload: false
      };
    },
    setGridEnabled,
    setGridPercent,
    setTool,
    toggleHandTool,
    async sendNow()
    {
      const result = await sendViewportSnapshot();
      return Object.assign({ result }, window.MelBoard.getState());
    },
    async shareNow()
    {
      await shareViewportPng();
      return window.MelBoard.getState();
    },
    async renderViewportNow()
    {
      return renderViewportBlob();
    },
    async pollNow()
    {
      await pollMeta();
      return window.MelBoard.getState();
    }
  };

  restoreGridPrefs();
  restoreLocal();
  setupMode();
  setupUi();
  updateGridUi();
  bindCanvas();
  resize();
  syncHistoryButtons();
  updateSendButton();
  connectSse();
  pollMeta();
  clearInterval(pollTimer);
  pollTimer = setInterval(pollMeta, META_POLL_MS);
  setStatus('подключение…', false);
})();
