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

test('grid is local view aid: size independent of zoom, not dirty, not in export', async () =>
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
    await page.evaluate(() => localStorage.removeItem('mel-v2:grid-prefs'));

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
        lastUploadedEditVersion: st.lastUploadedEditVersion
      };
    });

    await page.click('#gridBtn');
    await page.waitForFunction(() => window.MelBoard.getState().grid === true, { timeout: 2000 });
    const sizeVisible = await page.evaluate(() =>
    {
      const group = document.getElementById('gridSizeGroup');
      return group && !group.classList.contains('hidden');
    });
    assert.equal(sizeVisible, true);

    await page.click('#gridBiggerBtn');
    await page.waitForFunction(() => window.MelBoard.getState().gridSize > 40, { timeout: 2000 });

    const afterGrid = await page.evaluate(() =>
    {
      const st = window.MelBoard.getState();
      return {
        grid: st.grid,
        gridSize: st.gridSize,
        scale: st.scale,
        panX: st.panX,
        panY: st.panY,
        stroke0: st.strokes[0].points[0],
        dirty: st.dirty,
        localEditVersion: st.localEditVersion,
        lastUploadedEditVersion: st.lastUploadedEditVersion,
        prefs: JSON.parse(localStorage.getItem('mel-v2:grid-prefs') || '{}')
      };
    });
    assert.equal(afterGrid.grid, true);
    assert.ok(afterGrid.gridSize > 40);
    assert.equal(afterGrid.scale, before.scale);
    assert.equal(afterGrid.panX, before.panX);
    assert.equal(afterGrid.panY, before.panY);
    assert.equal(afterGrid.stroke0.x, before.stroke0.x);
    assert.equal(afterGrid.stroke0.y, before.stroke0.y);
    assert.equal(afterGrid.localEditVersion, before.localEditVersion);
    assert.equal(afterGrid.dirty, before.dirty);
    assert.equal(afterGrid.prefs.grid, true);
    assert.equal(afterGrid.prefs.gridSize, afterGrid.gridSize);

    // Zoom changes drawing scale but not the configured on-screen grid cell size.
    await page.evaluate(() =>
    {
      const canvas = document.getElementById('board');
      canvas.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -180,
        clientX: 640,
        clientY: 400,
        bubbles: true
      }));
    });
    const afterZoom = await page.evaluate(() =>
    {
      const st = window.MelBoard.getState();
      return { scale: st.scale, gridSize: st.gridSize };
    });
    assert.ok(afterZoom.scale > before.scale);
    assert.equal(afterZoom.gridSize, afterGrid.gridSize);

    // Viewport PNG export must not include grid pixels (board color only at empty corner).
    const exportProbe = await page.evaluate(async () =>
    {
      window.MelBoard.setGridEnabled(true);
      const withGrid = await window.MelBoard.renderViewportNow();
      // paintWorld omits grid; sample a corner that should stay board-dark if only grid differed.
      // Compare blob sizes: with strokes present, enabling grid must not change export bytes.
      const bytesA = withGrid.blob ? await withGrid.blob.arrayBuffer() : null;
      window.MelBoard.setGridEnabled(false);
      const noGrid = await window.MelBoard.renderViewportNow();
      const bytesB = noGrid.blob ? await noGrid.blob.arrayBuffer() : null;
      window.MelBoard.setGridEnabled(true);
      return {
        same: bytesA && bytesB && bytesA.byteLength === bytesB.byteLength
          && [...new Uint8Array(bytesA)].every((v, i) => v === new Uint8Array(bytesB)[i]),
        lenA: bytesA && bytesA.byteLength,
        lenB: bytesB && bytesB.byteLength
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
