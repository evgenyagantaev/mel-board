const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

async function waitForHealth(port, timeoutMs)
{
  const started = Date.now();
  while (Date.now() - started < timeoutMs)
  {
    try
    {
      const res = await fetch('http://127.0.0.1:' + port + '/health');
      if (res.ok)
      {
        return;
      }
    }
    catch (_err)
    {
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('server start timeout');
}

async function startServer(port)
{
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'mel-server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForHealth(port, 4000);
  return child;
}

async function launchBrowser()
{
  return puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,800']
  });
}

test('local LIFO undo/redo works without waiting for the network', async () =>
{
  const port = 4120;
  const child = await startServer(port);
  let browser;
  try
  {
    browser = await launchBrowser();
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, hasTouch: true });
    await page.goto('http://127.0.0.1:' + port + '/?room=uilocal1', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.MelBoard, { timeout: 5000 });

    await page.mouse.move(220, 240);
    await page.mouse.down();
    await page.mouse.move(360, 300, { steps: 10 });
    await page.mouse.up();
    await page.waitForFunction(() => window.MelBoard.getState().strokes.length === 1, { timeout: 3000 });

    await page.mouse.move(400, 260);
    await page.mouse.down();
    await page.mouse.move(520, 320, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(() => window.MelBoard.getState().strokes.length === 2, { timeout: 3000 });

    const before = await page.evaluate(() => window.MelBoard.getState().strokes.map((s) => s.id));
    await page.click('#undoBtn');
    await page.waitForFunction((id) =>
    {
      const ids = window.MelBoard.getState().strokes.map((s) => s.id);
      return ids.length === 1 && !ids.includes(id);
    }, { timeout: 3000 }, before[1]);

    await page.click('#redoBtn');
    await page.waitForFunction(() => window.MelBoard.getState().strokes.length === 2, { timeout: 3000 });
  }
  finally
  {
    if (browser)
    {
      await browser.close();
    }
    child.kill('SIGTERM');
  }
});

test('manual send uploads viewport only; no auto-upload after stroke', async () =>
{
  const port = 4121;
  const child = await startServer(port);
  let browser;
  try
  {
    browser = await launchBrowser();
    const editor = await browser.newPage();
    await editor.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, hasTouch: true });
    await editor.goto('http://127.0.0.1:' + port + '/?room=uisync1', { waitUntil: 'domcontentloaded' });
    await editor.waitForFunction(() => window.MelBoard, { timeout: 5000 });

    await editor.mouse.move(240, 250);
    await editor.mouse.down();
    await editor.mouse.move(420, 310, { steps: 12 });
    await editor.mouse.up();
    await editor.waitForFunction(() => window.MelBoard.getState().strokes.length === 1, { timeout: 3000 });

    const afterStroke = await editor.evaluate(() => window.MelBoard.getState());
    assert.equal(afterStroke.autoUpload, false);
    assert.ok(afterStroke.localEditVersion >= 1);
    assert.notEqual(afterStroke.localEditVersion, afterStroke.lastUploadedEditVersion);
    assert.equal(afterStroke.dirty, true);

    // Wait longer than the old 1s auto-sync window — must stay unsent.
    await new Promise((resolve) => setTimeout(resolve, 1400));
    const stillLocal = await (await fetch('http://127.0.0.1:' + port + '/api/snapshot/meta?room=uisync1')).json();
    assert.equal(stillLocal.version, 0);

    // Viewport render respects current zoom/pan aspect (not full-board fit).
    await editor.evaluate(() =>
    {
      const st = window.MelBoard.getState();
      // Zoom in so export is a framed crop, not the whole board pad-fit.
      window.MelBoard.getState();
      return st;
    });
    await editor.evaluate(() =>
    {
      // Directly nudge view through wheel-equivalent state via fit then zoom.
      const canvas = document.getElementById('board');
      const event = new WheelEvent('wheel', { deltaY: -120, clientX: 640, clientY: 400, bubbles: true });
      canvas.dispatchEvent(event);
    });
    const viewportShot = await editor.evaluate(async () =>
    {
      const shot = await window.MelBoard.renderViewportNow();
      return {
        width: shot.width,
        height: shot.height,
        mode: shot.mode,
        empty: shot.empty,
        ratio: shot.width / shot.height
      };
    });
    assert.equal(viewportShot.mode, 'viewport');
    assert.equal(viewportShot.empty, false);
    assert.ok(Math.abs(viewportShot.ratio - (1280 / 800)) < 0.05);

    await editor.click('#sendBtn');
    await editor.waitForFunction(() =>
    {
      const st = window.MelBoard.getState();
      return st.lastUploadedEditVersion === st.localEditVersion && !st.uploading;
    }, { timeout: 5000 });

    const meta = await (await fetch('http://127.0.0.1:' + port + '/api/snapshot/meta?room=uisync1')).json();
    assert.ok(meta.version >= 1);
    assert.equal(meta.empty, false);
    assert.ok(meta.width > 0);
    assert.ok(meta.height > 0);
    assert.ok(Math.abs((meta.width / meta.height) - (1280 / 800)) < 0.08);

    const mirror = await browser.newPage();
    await mirror.goto('http://127.0.0.1:' + port + '/?room=uisync1&view=1', { waitUntil: 'domcontentloaded' });
    await mirror.waitForFunction(() => window.MelBoard, { timeout: 5000 });
    await mirror.evaluate(() => window.MelBoard.pollNow());
    await mirror.waitForFunction(() => window.MelBoard.getState().hasRemoteImage === true, { timeout: 5000 });
    const mirrorState = await mirror.evaluate(() => window.MelBoard.getState());
    assert.ok(mirrorState.lastSeenRemoteVersion >= 1);
  }
  finally
  {
    if (browser)
    {
      await browser.close();
    }
    child.kill('SIGTERM');
  }
});

test('viewer ignores own senderId and updates when remote version advances', async () =>
{
  const port = 4122;
  const child = await startServer(port);
  let browser;
  try
  {
    browser = await launchBrowser();
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:' + port + '/?room=uiown1&view=1', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.MelBoard, { timeout: 5000 });
    const myId = await page.evaluate(() => window.MelBoard.getState().clientId);

    // Upload pretending to be this viewer — should be ignored for image apply.
    const tiny = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    await fetch('http://127.0.0.1:' + port + '/api/snapshot?room=uiown1', {
      method: 'PUT',
      headers: {
        'Content-Type': 'image/png',
        'X-Client-Id': myId,
        'X-Board-Width': '8',
        'X-Board-Height': '8',
        'X-Empty': '0'
      },
      body: tiny
    });
    await page.evaluate(() => window.MelBoard.pollNow());
    await new Promise((resolve) => setTimeout(resolve, 300));
    let st = await page.evaluate(() => window.MelBoard.getState());
    assert.equal(st.hasRemoteImage, false);

    await fetch('http://127.0.0.1:' + port + '/api/snapshot?room=uiown1', {
      method: 'PUT',
      headers: {
        'Content-Type': 'image/png',
        'X-Client-Id': 'someone-else',
        'X-Board-Width': '8',
        'X-Board-Height': '8',
        'X-Empty': '0'
      },
      body: tiny
    });
    await page.evaluate(() => window.MelBoard.pollNow());
    await page.waitForFunction(() => window.MelBoard.getState().hasRemoteImage === true, { timeout: 5000 });
    st = await page.evaluate(() => window.MelBoard.getState());
    assert.ok(st.lastSeenRemoteVersion >= 2);
  }
  finally
  {
    if (browser)
    {
      await browser.close();
    }
    child.kill('SIGTERM');
  }
});

test('editor send does not paint own snapshot as background; others still do', async () =>
{
  const port = 4125;
  const child = await startServer(port);
  let browser;
  try
  {
    browser = await launchBrowser();
    const editor = await browser.newPage();
    await editor.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, hasTouch: true });
    await editor.goto('http://127.0.0.1:' + port + '/?room=uiownbg1', { waitUntil: 'domcontentloaded' });
    await editor.waitForFunction(() => window.MelBoard, { timeout: 5000 });

    await editor.mouse.move(260, 270);
    await editor.mouse.down();
    await editor.mouse.move(440, 330, { steps: 10 });
    await editor.mouse.up();
    await editor.waitForFunction(() => window.MelBoard.getState().strokes.length === 1, { timeout: 3000 });

    await editor.click('#sendBtn');
    await editor.waitForFunction(() =>
    {
      const st = window.MelBoard.getState();
      return st.lastUploadedEditVersion === st.localEditVersion && !st.uploading && st.lastOwnSentVersion >= 1;
    }, { timeout: 5000 });

    // Give SSE / meta poll a chance to race the PUT response.
    await new Promise((resolve) => setTimeout(resolve, 800));
    await editor.evaluate(() => window.MelBoard.pollNow());
    await new Promise((resolve) => setTimeout(resolve, 200));

    let st = await editor.evaluate(() => window.MelBoard.getState());
    assert.equal(st.hasRemoteImage, false);
    assert.ok(st.lastOwnSentVersion >= 1);
    assert.ok(st.lastSeenRemoteVersion >= st.lastOwnSentVersion);

    const tiny = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    await fetch('http://127.0.0.1:' + port + '/api/snapshot?room=uiownbg1', {
      method: 'PUT',
      headers: {
        'Content-Type': 'image/png',
        'X-Client-Id': 'other-tablet',
        'X-Board-Width': '8',
        'X-Board-Height': '8',
        'X-Empty': '0'
      },
      body: tiny
    });
    await editor.evaluate(() => window.MelBoard.pollNow());
    await editor.waitForFunction(() => window.MelBoard.getState().hasRemoteImage === true, { timeout: 5000 });
    st = await editor.evaluate(() => window.MelBoard.getState());
    assert.ok(st.lastSeenRemoteVersion > st.lastOwnSentVersion);
  }
  finally
  {
    if (browser)
    {
      await browser.close();
    }
    child.kill('SIGTERM');
  }
});

test('after reload own sent snapshot stays off background with stable clientId', async () =>
{
  const port = 4127;
  const child = await startServer(port);
  let browser;
  try
  {
    browser = await launchBrowser();
    const editor = await browser.newPage();
    await editor.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, hasTouch: true });
    await editor.goto('http://127.0.0.1:' + port + '/?room=uireload1', { waitUntil: 'domcontentloaded' });
    await editor.waitForFunction(() => window.MelBoard, { timeout: 5000 });

    const before = await editor.evaluate(() =>
    {
      return {
        clientId: window.MelBoard.getState().clientId,
        stored: localStorage.getItem('mel-v2:client-id:edit')
      };
    });
    assert.ok(before.clientId);
    assert.equal(before.stored, before.clientId);

    await editor.mouse.move(280, 260);
    await editor.mouse.down();
    await editor.mouse.move(460, 320, { steps: 10 });
    await editor.mouse.up();
    await editor.waitForFunction(() => window.MelBoard.getState().strokes.length === 1, { timeout: 3000 });

    await editor.click('#sendBtn');
    await editor.waitForFunction(() =>
    {
      const st = window.MelBoard.getState();
      return st.lastUploadedEditVersion === st.localEditVersion && !st.uploading && st.lastOwnSentVersion >= 1;
    }, { timeout: 5000 });

    const metaBefore = await (await fetch('http://127.0.0.1:' + port + '/api/snapshot/meta?room=uireload1')).json();
    assert.equal(metaBefore.senderId, before.clientId);
    assert.ok(metaBefore.version >= 1);

    // New page instance, same origin localStorage — simulates device reload.
    await editor.reload({ waitUntil: 'domcontentloaded' });
    await editor.waitForFunction(() => window.MelBoard, { timeout: 5000 });
    await editor.evaluate(() => window.MelBoard.pollNow());
    await new Promise((resolve) => setTimeout(resolve, 400));

    const after = await editor.evaluate(() =>
    {
      const st = window.MelBoard.getState();
      return {
        clientId: st.clientId,
        stored: localStorage.getItem('mel-v2:client-id:edit'),
        hasRemoteImage: st.hasRemoteImage,
        lastSeenRemoteVersion: st.lastSeenRemoteVersion,
        lastOwnSentVersion: st.lastOwnSentVersion
      };
    });
    assert.equal(after.clientId, before.clientId);
    assert.equal(after.stored, before.clientId);
    assert.equal(after.hasRemoteImage, false);
    assert.ok(after.lastSeenRemoteVersion >= metaBefore.version);
    assert.ok(after.lastOwnSentVersion >= metaBefore.version);

    const tiny = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    await fetch('http://127.0.0.1:' + port + '/api/snapshot?room=uireload1', {
      method: 'PUT',
      headers: {
        'Content-Type': 'image/png',
        'X-Client-Id': 'other-device',
        'X-Board-Width': '8',
        'X-Board-Height': '8',
        'X-Empty': '0'
      },
      body: tiny
    });
    await editor.evaluate(() => window.MelBoard.pollNow());
    await editor.waitForFunction(() => window.MelBoard.getState().hasRemoteImage === true, { timeout: 5000 });
  }
  finally
  {
    if (browser)
    {
      await browser.close();
    }
    child.kill('SIGTERM');
  }
});

test('top-bar hand toggles pan mode; undo/redo icons stay wired', async () =>
{
  const port = 4126;
  const child = await startServer(port);
  let browser;
  try
  {
    browser = await launchBrowser();
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, hasTouch: true });
    await page.goto('http://127.0.0.1:' + port + '/?room=uihand1', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.MelBoard, { timeout: 5000 });

    await page.mouse.move(200, 280);
    await page.mouse.down();
    await page.mouse.move(300, 340, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(() => window.MelBoard.getState().strokes.length === 1, { timeout: 3000 });

    const top = await page.evaluate(() =>
    {
      const undo = document.getElementById('undoBtn');
      const redo = document.getElementById('redoBtn');
      const hand = document.getElementById('handBtn');
      const bar = document.getElementById('topActions');
      return {
        inTop: !!(bar && bar.contains(undo) && bar.contains(redo) && bar.contains(hand)),
        undoDisabled: undo.disabled,
        redoDisabled: redo.disabled,
        shareExists: !!document.getElementById('shareBtn')
      };
    });
    assert.equal(top.inTop, true);
    assert.equal(top.undoDisabled, false);
    assert.equal(top.redoDisabled, true);
    assert.equal(top.shareExists, true);

    await page.evaluate(() => window.MelBoard.toggleHandTool());
    await page.waitForFunction(() => window.MelBoard.getState().tool === 'hand', { timeout: 2000 });
    assert.equal(await page.evaluate(() => document.getElementById('handBtn').classList.contains('active')), true);

    await page.evaluate(() => window.MelBoard.toggleHandTool());
    await page.waitForFunction(() => window.MelBoard.getState().tool === 'draw', { timeout: 2000 });

    await page.evaluate(() => document.getElementById('eraseBtn').click());
    await page.waitForFunction(() => window.MelBoard.getState().tool === 'erase', { timeout: 2000 });
    await page.evaluate(() => window.MelBoard.toggleHandTool());
    await page.waitForFunction(() => window.MelBoard.getState().tool === 'hand', { timeout: 2000 });
    await page.evaluate(() => window.MelBoard.toggleHandTool());
    await page.waitForFunction(() => window.MelBoard.getState().tool === 'erase', { timeout: 2000 });

    await page.evaluate(() => document.getElementById('undoBtn').click());
    await page.waitForFunction(() => window.MelBoard.getState().strokes.length === 0, { timeout: 3000 });
  }
  finally
  {
    if (browser)
    {
      await browser.close();
    }
    child.kill('SIGTERM');
  }
});

test('bare root URL joins shared main room for editor and mirror', async () =>
{
  const port = 4123;
  const child = await startServer(port);
  let browser;
  try
  {
    browser = await launchBrowser();
    const editor = await browser.newPage();
    await editor.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'domcontentloaded' });
    await editor.waitForFunction(() => window.MelBoard && window.MelBoard.getState().room === 'main', { timeout: 5000 });
    const mirror = await browser.newPage();
    await mirror.goto('http://127.0.0.1:' + port + '/?view=1', { waitUntil: 'domcontentloaded' });
    await mirror.waitForFunction(() => window.MelBoard && window.MelBoard.getState().room === 'main', { timeout: 5000 });
  }
  finally
  {
    if (browser)
    {
      await browser.close();
    }
    child.kill('SIGTERM');
  }
});

test('world grid percent control; on by default; size change does not move strokes; not dirty/export', async () =>
{
  const port = 4124;
  const child = await startServer(port);
  let browser;
  try
  {
    browser = await launchBrowser();
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, hasTouch: true });
    await page.goto('http://127.0.0.1:' + port + '/?room=uigrid1', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.MelBoard, { timeout: 5000 });
    await page.evaluate(() =>
    {
      localStorage.removeItem('mel-v2:grid-prefs');
      localStorage.removeItem('mel-v2:grid-prefs-v2');
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.MelBoard, { timeout: 5000 });

    const atStart = await page.evaluate(() => window.MelBoard.getState());
    assert.equal(atStart.grid, true);
    assert.equal(atStart.gridPercent, 100);
    assert.equal(atStart.gridSize, 256);

    await page.mouse.move(300, 280);
    await page.mouse.down();
    await page.mouse.move(480, 340, { steps: 10 });
    await page.mouse.up();
    await page.waitForFunction(() => window.MelBoard.getState().strokes.length === 1, { timeout: 3000 });

    const before = await page.evaluate(() =>
    {
      const st = window.MelBoard.getState();
      return {
        scale: st.scale,
        panX: st.panX,
        panY: st.panY,
        stroke0: st.strokes[0].points[0],
        dirty: st.dirty,
        localEditVersion: st.localEditVersion,
        gridPercent: st.gridPercent
      };
    });

    await page.click('#gridBiggerBtn');
    await page.waitForFunction(() => window.MelBoard.getState().gridPercent === 105, { timeout: 2000 });

    const afterSize = await page.evaluate(() =>
    {
      const st = window.MelBoard.getState();
      return {
        gridPercent: st.gridPercent,
        gridSize: st.gridSize,
        scale: st.scale,
        panX: st.panX,
        panY: st.panY,
        stroke0: st.strokes[0].points[0],
        dirty: st.dirty,
        localEditVersion: st.localEditVersion,
        label: document.getElementById('gridSizeLabel').textContent,
        prefs: JSON.parse(localStorage.getItem('mel-v2:grid-prefs-v2') || '{}')
      };
    });
    assert.equal(afterSize.gridPercent, 105);
    assert.ok(Math.abs(afterSize.gridSize - 268.8) < 1e-6);
    assert.equal(afterSize.label, '105%');
    assert.equal(afterSize.scale, before.scale);
    assert.equal(afterSize.panX, before.panX);
    assert.equal(afterSize.panY, before.panY);
    assert.equal(afterSize.stroke0.x, before.stroke0.x);
    assert.equal(afterSize.stroke0.y, before.stroke0.y);
    assert.equal(afterSize.localEditVersion, before.localEditVersion);
    assert.equal(afterSize.dirty, before.dirty);
    assert.equal(afterSize.prefs.gridPercent, 105);

    // Toggle off mid-session, reload — grid must be on again; percent remembered.
    await page.click('#gridBtn');
    await page.waitForFunction(() => window.MelBoard.getState().grid === false, { timeout: 2000 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.MelBoard, { timeout: 5000 });
    const afterReload = await page.evaluate(() => window.MelBoard.getState());
    assert.equal(afterReload.grid, true);
    assert.equal(afterReload.gridPercent, 105);

    const lock = await page.evaluate(() =>
    {
      const Geo = window.MelGeometry;
      const st = window.MelBoard.getState();
      const cell = st.gridSize;
      const worldX = cell * 3;
      const worldY = cell * 2;
      const beforeZoom = Geo.worldToScreen(worldX, worldY, st.panX, st.panY, st.scale);
      const canvas = document.getElementById('board');
      canvas.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -180,
        clientX: 640,
        clientY: 400,
        bubbles: true
      }));
      const st2 = window.MelBoard.getState();
      const afterZoom = Geo.worldToScreen(worldX, worldY, st2.panX, st2.panY, st2.scale);
      return {
        gridPercentSame: st2.gridPercent === st.gridPercent,
        scaleGrew: st2.scale > st.scale,
        mappedWithScale: Math.abs(
          (afterZoom.x - st2.panX) / st2.scale - (beforeZoom.x - st.panX) / st.scale
        ) < 1e-6
      };
    });
    assert.equal(lock.gridPercentSame, true);
    assert.equal(lock.scaleGrew, true);
    assert.equal(lock.mappedWithScale, true);

    const exportProbe = await page.evaluate(async () =>
    {
      window.MelBoard.setGridEnabled(true);
      const withGrid = await window.MelBoard.renderViewportNow();
      const bytesA = withGrid.blob ? await withGrid.blob.arrayBuffer() : null;
      window.MelBoard.setGridEnabled(false);
      const noGrid = await window.MelBoard.renderViewportNow();
      const bytesB = noGrid.blob ? await noGrid.blob.arrayBuffer() : null;
      window.MelBoard.setGridEnabled(true);
      const a = new Uint8Array(bytesA);
      const b = new Uint8Array(bytesB);
      return {
        same: a.length === b.length && a.every((v, i) => v === b[i])
      };
    });
    assert.equal(exportProbe.same, true);
  }
  finally
  {
    if (browser)
    {
      await browser.close();
    }
    child.kill('SIGTERM');
  }
});
