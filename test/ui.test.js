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

async function pinch(page, fromDist, toDist)
{
  const client = await page.createCDPSession();
  const midX = 420;
  const midY = 300;
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: midX - fromDist / 2, y: midY, id: 1 }]
  });
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { x: midX - fromDist / 2, y: midY, id: 1 },
      { x: midX + fromDist / 2, y: midY, id: 2 }
    ]
  });
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [
      { x: midX - toDist / 2, y: midY, id: 1 },
      { x: midX + toDist / 2 + 30, y: midY + 20, id: 2 }
    ]
  });
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: []
  });
  await client.detach();
}

test('chalkboard draws, pinches, guards artifacts, undoes, exports, and mirrors', async () =>
{
  const port = 4120;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let browser;
  try
  {
    await waitForHealth(port, 4000);
    browser = await puppeteer.launch({
      executablePath: '/usr/bin/google-chrome',
      headless: 'new',
      args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,800']
    });

    const editor = await browser.newPage();
    await editor.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, hasTouch: true });
    await editor.goto('http://127.0.0.1:' + port + '/?room=uitest1', { waitUntil: 'domcontentloaded' });
    await editor.waitForFunction(() => window.MelBoard && window.MelBoard.getState().connected, { timeout: 5000 });

    await editor.mouse.move(240, 220);
    await editor.mouse.down();
    await editor.mouse.move(420, 300, { steps: 12 });
    await editor.mouse.up();
    await editor.waitForFunction(() => window.MelBoard.getState().strokes.length === 1, { timeout: 3000 });

    const beforeZoom = await editor.evaluate(() => window.MelBoard.getState().scale);
    await editor.mouse.move(400, 300);
    await editor.mouse.wheel({ deltaY: -240 });
    await editor.waitForFunction((scale) => window.MelBoard.getState().scale > scale, { timeout: 3000 }, beforeZoom);

    const beforePinch = await editor.evaluate(() => window.MelBoard.getState());
    await pinch(editor, 140, 280);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const afterPinch = await editor.evaluate(() => window.MelBoard.getState());
    assert.equal(afterPinch.strokes.length, beforePinch.strokes.length);
    assert.ok(afterPinch.scale > beforePinch.scale);

    await editor.click('#undoBtn');
    await editor.waitForFunction(() => window.MelBoard.getState().strokes.length === 0, { timeout: 3000 });

    await editor.mouse.move(260, 240);
    await editor.mouse.down();
    await editor.mouse.move(500, 340, { steps: 10 });
    await editor.mouse.up();
    await editor.waitForFunction(() => window.MelBoard.getState().strokes.length === 1, { timeout: 3000 });

    const pngBytes = await editor.evaluate(async () =>
    {
      const canvasEl = window.MelBoard.exportCanvas();
      const blob = await new Promise((resolve) => canvasEl.toBlob(resolve, 'image/png'));
      return blob.size;
    });
    assert.ok(pngBytes > 800);

    const mirror = await browser.newPage();
    await mirror.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
    await mirror.goto('http://127.0.0.1:' + port + '/?room=uitest1&view=1', { waitUntil: 'domcontentloaded' });
    await mirror.waitForFunction(() => window.MelBoard && window.MelBoard.getState().strokes.length === 1, { timeout: 5000 });
    const mirrorState = await mirror.evaluate(() =>
    {
      return {
        viewMode: window.MelBoard.getState().viewMode,
        toolbarHidden: document.getElementById('toolbar').classList.contains('hidden'),
        viewerVisible: !document.getElementById('viewerBar').classList.contains('hidden'),
        follow: document.getElementById('followToggle').checked
      };
    });
    assert.equal(mirrorState.viewMode, true);
    assert.equal(mirrorState.toolbarHidden, true);
    assert.equal(mirrorState.viewerVisible, true);
    assert.equal(mirrorState.follow, true);

    const editorScale = await editor.evaluate(() =>
    {
      window.MelBoard.fitAll();
      return window.MelBoard.getState().scale;
    });
    await mirror.waitForFunction((scale) => Math.abs(window.MelBoard.getState().scale - scale) < 0.05, { timeout: 3000 }, editorScale);

    await editor.bringToFront();
    await editor.click('#clearBtn', { timeout: 3000 });
    await editor.click('#confirmClearYes', { timeout: 3000 });
    await editor.waitForFunction(() => window.MelBoard.getState().strokes.length === 0, { timeout: 3000 });
    await mirror.waitForFunction(() => window.MelBoard.getState().strokes.length === 0, { timeout: 3000 });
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

test('undo removes the last local stroke even before server ack', async () =>
{
  const port = 4122;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let browser;
  try
  {
    await waitForHealth(port, 4000);
    browser = await puppeteer.launch({
      executablePath: '/usr/bin/google-chrome',
      headless: 'new',
      args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,800']
    });

    const editor = await browser.newPage();
    await editor.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, hasTouch: true });
    await editor.goto('http://127.0.0.1:' + port + '/?room=undoui1', { waitUntil: 'domcontentloaded' });
    await editor.waitForFunction(() => window.MelBoard && window.MelBoard.getState().connected, { timeout: 5000 });

    await editor.mouse.move(220, 240);
    await editor.mouse.down();
    await editor.mouse.move(360, 300, { steps: 10 });
    await editor.mouse.up();
    await editor.waitForFunction(() => window.MelBoard.getState().strokes.length === 1, { timeout: 3000 });

    await editor.mouse.move(400, 260);
    await editor.mouse.down();
    await editor.mouse.move(520, 320, { steps: 8 });
    await editor.mouse.up();
    await editor.waitForFunction(() => window.MelBoard.getState().strokes.length === 2, { timeout: 3000 });

    await editor.click('#undoBtn');
    await editor.waitForFunction(() => window.MelBoard.getState().strokes.length === 1, { timeout: 3000 });
    await editor.click('#undoBtn');
    await editor.waitForFunction(() => window.MelBoard.getState().strokes.length === 0, { timeout: 3000 });

    const mirror = await browser.newPage();
    await mirror.goto('http://127.0.0.1:' + port + '/?room=undoui1&view=1', { waitUntil: 'domcontentloaded' });
    await mirror.waitForFunction(() => window.MelBoard && window.MelBoard.getState().connected, { timeout: 5000 });
    await mirror.waitForFunction(() => window.MelBoard.getState().strokes.length === 0, { timeout: 5000 });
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

test('undo follows draw seq LIFO after scrambled stroke array order', async () =>
{
  const port = 4123;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let browser;
  try
  {
    await waitForHealth(port, 4000);
    browser = await puppeteer.launch({
      executablePath: '/usr/bin/google-chrome',
      headless: 'new',
      args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,800']
    });

    const editor = await browser.newPage();
    await editor.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, hasTouch: true });
    await editor.goto('http://127.0.0.1:' + port + '/?room=undolifo2', { waitUntil: 'domcontentloaded' });
    await editor.waitForFunction(() => window.MelBoard && window.MelBoard.getState().connected, { timeout: 5000 });

    const strokes = [];
    const draws = [
      [200, 220, 320, 280],
      [360, 240, 480, 300],
      [520, 210, 640, 290]
    ];
    for (let i = 0; i < draws.length; i++)
    {
      const [x0, y0, x1, y1] = draws[i];
      await editor.mouse.move(x0, y0);
      await editor.mouse.down();
      await editor.mouse.move(x1, y1, { steps: 8 });
      await editor.mouse.up();
      await editor.waitForFunction(
        (count) => window.MelBoard.getState().strokes.length === count,
        { timeout: 3000 },
        i + 1
      );
      const ids = await editor.evaluate(() => window.MelBoard.getState().strokes.map((stroke) => ({
        id: stroke.id,
        seq: stroke.seq
      })));
      strokes.push(ids[ids.length - 1]);
    }

    assert.equal(strokes.length, 3);
    assert.ok(strokes[0].seq < strokes[1].seq && strokes[1].seq < strokes[2].seq);

    // Simulate snapshot/retry reordering while leaving seq values intact.
    const orderBefore = await editor.evaluate(() =>
    {
      const live = window.MelBoard.getState().strokes;
      if (live.length === 3)
      {
        const copy = live.slice();
        live.splice(0, live.length, copy[2], copy[0], copy[1]);
      }
      return live.map((stroke) => stroke.id);
    });
    assert.equal(orderBefore.length, 3);
    assert.notDeepEqual(orderBefore, strokes.map((stroke) => stroke.id));

    await editor.click('#undoBtn');
    await editor.waitForFunction((id) =>
    {
      const ids = window.MelBoard.getState().strokes.map((stroke) => stroke.id);
      return ids.length === 2 && !ids.includes(id);
    }, { timeout: 3000 }, strokes[2].id);

    await editor.click('#undoBtn');
    await editor.waitForFunction((id) =>
    {
      const ids = window.MelBoard.getState().strokes.map((stroke) => stroke.id);
      return ids.length === 1 && !ids.includes(id);
    }, { timeout: 3000 }, strokes[1].id);

    await editor.click('#undoBtn');
    await editor.waitForFunction(() => window.MelBoard.getState().strokes.length === 0, { timeout: 3000 });

    const mirror = await browser.newPage();
    await mirror.goto('http://127.0.0.1:' + port + '/?room=undolifo2&view=1', { waitUntil: 'domcontentloaded' });
    await mirror.waitForFunction(() => window.MelBoard && window.MelBoard.getState().connected, { timeout: 5000 });
    await mirror.waitForFunction(() => window.MelBoard.getState().strokes.length === 0, { timeout: 5000 });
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
  const port = 4121;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let browser;
  try
  {
    await waitForHealth(port, 4000);
    browser = await puppeteer.launch({
      executablePath: '/usr/bin/google-chrome',
      headless: 'new',
      args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,800']
    });

    const editor = await browser.newPage();
    await editor.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, hasTouch: true });
    await editor.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'domcontentloaded' });
    await editor.waitForFunction(() => window.MelBoard && window.MelBoard.getState().connected, { timeout: 5000 });

    const editorMeta = await editor.evaluate(() =>
    {
      return {
        room: window.MelBoard.getState().room,
        href: location.href,
        search: location.search
      };
    });
    assert.equal(editorMeta.room, 'main');
    assert.equal(editorMeta.search, '');

    await editor.mouse.move(240, 220);
    await editor.mouse.down();
    await editor.mouse.move(420, 300, { steps: 12 });
    await editor.mouse.up();
    await editor.waitForFunction(() => window.MelBoard.getState().strokes.length === 1, { timeout: 3000 });

    const mirror = await browser.newPage();
    await mirror.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
    await mirror.goto('http://127.0.0.1:' + port + '/?view=1', { waitUntil: 'domcontentloaded' });
    await mirror.waitForFunction(() => window.MelBoard && window.MelBoard.getState().connected, { timeout: 5000 });
    await mirror.waitForFunction(() => window.MelBoard.getState().strokes.length === 1, { timeout: 5000 });

    const mirrorMeta = await mirror.evaluate(() =>
    {
      return {
        room: window.MelBoard.getState().room,
        viewMode: window.MelBoard.getState().viewMode,
        search: location.search
      };
    });
    assert.equal(mirrorMeta.room, 'main');
    assert.equal(mirrorMeta.viewMode, true);
    assert.equal(mirrorMeta.search, '?view=1');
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
