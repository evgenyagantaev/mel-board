const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { WebSocket } = require('ws');
const path = require('node:path');

function waitFor(predicate, timeoutMs)
{
  const started = Date.now();
  return new Promise((resolve, reject) =>
  {
    const timer = setInterval(() =>
    {
      if (predicate())
      {
        clearInterval(timer);
        resolve();
      }
      else if (Date.now() - started > timeoutMs)
      {
        clearInterval(timer);
        reject(new Error('timeout'));
      }
    }, 20);
  });
}

function openClient(port, room, client, view)
{
  return new Promise((resolve, reject) =>
  {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
    const messages = [];
    ws.on('open', () =>
    {
      ws.send(JSON.stringify({ type: 'hello', room, client, view: !!view }));
    });
    ws.on('message', (raw) =>
    {
      messages.push(JSON.parse(String(raw)));
    });
    ws.on('error', reject);
    waitFor(() => messages.some((item) => item.type === 'snapshot'), 3000)
      .then(() => resolve({ ws, messages }))
      .catch(reject);
  });
}

test('editor stroke reaches the mirror and undo clears it', async () =>
{
  const port = 3900 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try
  {
    await waitFor(() => true, 10);
    await new Promise((resolve, reject) =>
    {
      const timer = setTimeout(() => reject(new Error('server start timeout')), 4000);
      child.stdout.on('data', (chunk) =>
      {
        if (String(chunk).includes('listening'))
        {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', (code) =>
      {
        clearTimeout(timer);
        reject(new Error('server exited ' + code));
      });
    });

    const room = 'roomt1';
    const editor = await openClient(port, room, 'editor-1', false);
    const mirror = await openClient(port, room, 'mirror-1', true);

    const stroke = {
      id: 'stroke-1',
      color: '#ffe066',
      width: 4.6,
      type: 'chalk',
      points: [{ x: 10, y: 12 }, { x: 40, y: 48 }, { x: 70, y: 20 }]
    };
    editor.ws.send(JSON.stringify({ type: 'stroke', stroke }));
    await waitFor(() => mirror.messages.some((item) => item.type === 'stroke' && item.stroke.id === 'stroke-1'), 3000);

    editor.ws.send(JSON.stringify({
      type: 'viewport',
      viewport: { cx: 30, cy: 40, scale: 1.5 }
    }));
    await waitFor(() => mirror.messages.some((item) => item.type === 'viewport' && item.viewport.scale === 1.5), 3000);

    editor.ws.send(JSON.stringify({ type: 'undo' }));
    await waitFor(() => mirror.messages.some((item) => item.type === 'history' && item.strokes.length === 0), 3000);

    mirror.ws.send(JSON.stringify({ type: 'clear' }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const lateHistory = mirror.messages.filter((item) => item.type === 'history');
    assert.equal(lateHistory[lateHistory.length - 1].strokes.length, 0);

    editor.ws.close();
    mirror.ws.close();
  }
  finally
  {
    child.kill('SIGTERM');
  }
});

test('handwriting-like strokes keep full point paths on the mirror over WS', async () =>
{
  const port = 3900 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try
  {
    await waitFor(() => true, 10);
    await new Promise((resolve, reject) =>
    {
      const timer = setTimeout(() => reject(new Error('server start timeout')), 4000);
      child.stdout.on('data', (chunk) =>
      {
        if (String(chunk).includes('listening'))
        {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', (code) =>
      {
        clearTimeout(timer);
        reject(new Error('server exited ' + code));
      });
    });

    const room = 'handwrite1';
    const editor = await openClient(port, room, 'editor-hw', false);
    const mirror = await openClient(port, room, 'mirror-hw', true);
    const expected = [];

    for (let s = 0; s < 24; s++)
    {
      const count = s % 5 === 0 ? 3 : 180 + (s % 7) * 40;
      const points = [];
      for (let i = 0; i < count; i++)
      {
        // Curvy handwriting-like path (not a straight chord).
        const t = i / Math.max(1, count - 1);
        points.push({
          x: s * 30 + i * 0.45 + Math.sin(i / 6) * 10,
          y: 40 + Math.cos(i / 5) * 16 + t * 8
        });
      }
      const stroke = {
        id: 'hw-' + s,
        color: '#f5f5f0',
        width: 4.6,
        type: 'chalk',
        points
      };
      expected.push({ id: stroke.id, count });
      if (count > 10)
      {
        for (let step = 1; step <= 8; step++)
        {
          editor.ws.send(JSON.stringify({
            type: 'live',
            stroke: {
              ...stroke,
              points: points.slice(0, Math.max(2, Math.floor((points.length * step) / 8)))
            }
          }));
        }
      }
      editor.ws.send(JSON.stringify({ type: 'stroke', stroke }));
    }

    for (const item of expected)
    {
      await waitFor(() => mirror.messages.some((msg) => msg.type === 'stroke' && msg.stroke.id === item.id), 5000);
      const got = mirror.messages.find((msg) => msg.type === 'stroke' && msg.stroke.id === item.id);
      assert.ok(got.stroke.points.length >= Math.min(item.count, 2500));
      if (item.count >= 100)
      {
        assert.ok(
          got.stroke.points.length >= 100,
          'long stroke ' + item.id + ' arrived with only ' + got.stroke.points.length + ' points'
        );
      }
    }

    // Stale live with 2 points must not recreate after commit.
    const committed = mirror.messages.find((msg) => msg.type === 'stroke' && msg.stroke.id === 'hw-1');
    const liveBefore = mirror.messages.filter((msg) => msg.type === 'live' && msg.stroke && msg.stroke.id === 'hw-1').length;
    editor.ws.send(JSON.stringify({
      type: 'live',
      stroke: {
        id: 'hw-1',
        color: '#f5f5f0',
        width: 4.6,
        type: 'chalk',
        points: [{ x: 0, y: 0 }, { x: 1, y: 1 }]
      }
    }));
    await new Promise((resolve) => setTimeout(resolve, 120));
    const liveAfter = mirror.messages.filter((msg) => msg.type === 'live' && msg.stroke && msg.stroke.id === 'hw-1').length;
    assert.equal(liveAfter, liveBefore);
    assert.ok(committed.stroke.points.length >= 100);

    editor.ws.close();
    mirror.ws.close();
  }
  finally
  {
    child.kill('SIGTERM');
  }
});

test('handwriting-like strokes keep full point paths over SSE uplink', async () =>
{
  const port = 3900 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try
  {
    await waitFor(() => true, 10);
    await new Promise((resolve, reject) =>
    {
      const timer = setTimeout(() => reject(new Error('server start timeout')), 4000);
      child.stdout.on('data', (chunk) =>
      {
        if (String(chunk).includes('listening'))
        {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', (code) =>
      {
        clearTimeout(timer);
        reject(new Error('server exited ' + code));
      });
    });

    const room = 'ssehand1';
    const editorId = 'editor-sse';
    const mirror = await openClient(port, room, 'mirror-sse', true);

    // Editor uses SSE stream + POST /api/message (no WebSocket).
    const stream = await fetch('http://127.0.0.1:' + port + '/api/stream?room=' + room + '&client=' + editorId);
    assert.equal(stream.ok, true);
    // Allow SSE join to register before posting.
    await new Promise((resolve) => setTimeout(resolve, 80));

    async function postMessage(message)
    {
      const res = await fetch('http://127.0.0.1:' + port + '/api/message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room, client: editorId, message })
      });
      assert.equal(res.ok, true);
    }

    for (let s = 0; s < 10; s++)
    {
      const count = 220;
      const points = [];
      for (let i = 0; i < count; i++)
      {
        points.push({ x: i * 0.5, y: Math.sin(i / 7) * 14 + s * 5 });
      }
      const stroke = {
        id: 'sse-' + s,
        color: '#ffe066',
        width: 2.4,
        type: 'chalk',
        points
      };
      await postMessage({
        type: 'live',
        stroke: { ...stroke, points: points.slice(0, 12) }
      });
      await postMessage({ type: 'stroke', stroke });
      await waitFor(() => mirror.messages.some((msg) => msg.type === 'stroke' && msg.stroke.id === stroke.id), 4000);
      const got = mirror.messages.find((msg) => msg.type === 'stroke' && msg.stroke.id === stroke.id);
      assert.equal(got.stroke.points.length, count);
    }

    mirror.ws.close();
    if (stream.body && stream.body.cancel)
    {
      await stream.body.cancel();
    }
  }
  finally
  {
    child.kill('SIGTERM');
  }
});

test('dense long strokes still reach the mirror under live update flood', async () =>
{
  const port = 3900 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try
  {
    await waitFor(() => true, 10);
    await new Promise((resolve, reject) =>
    {
      const timer = setTimeout(() => reject(new Error('server start timeout')), 4000);
      child.stdout.on('data', (chunk) =>
      {
        if (String(chunk).includes('listening'))
        {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', (code) =>
      {
        clearTimeout(timer);
        reject(new Error('server exited ' + code));
      });
    });

    const room = 'denseroom';
    const editor = await openClient(port, room, 'editor-dense', false);
    const mirror = await openClient(port, room, 'mirror-dense', true);

    const longIds = [];
    for (let s = 0; s < 12; s++)
    {
      const points = [];
      const count = s % 4 === 0 ? 8 : 1100;
      for (let i = 0; i < count; i++)
      {
        points.push({ x: i * 0.55 + s * 3, y: Math.sin(i / 10) * 18 + s });
      }
      const stroke = {
        id: 'dense-' + s,
        color: '#f5f5f0',
        width: 4.6,
        type: 'chalk',
        points
      };
      if (count > 20)
      {
        longIds.push(stroke.id);
        for (let step = 1; step <= 12; step++)
        {
          editor.ws.send(JSON.stringify({
            type: 'live',
            stroke: {
              ...stroke,
              points: points.slice(0, Math.max(2, Math.floor((points.length * step) / 12)))
            }
          }));
        }
      }
      editor.ws.send(JSON.stringify({ type: 'stroke', stroke }));
    }

    for (const id of longIds)
    {
      await waitFor(() => mirror.messages.some((item) => item.type === 'stroke' && item.stroke.id === id), 4000);
    }
    const shortOk = mirror.messages.some((item) => item.type === 'stroke' && item.stroke.id === 'dense-0');
    assert.equal(shortOk, true);

    editor.ws.close();
    mirror.ws.close();
  }
  finally
  {
    child.kill('SIGTERM');
  }
});

test('default main room syncs between two clients without custom room ids', async () =>
{
  const port = 3900 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try
  {
    await waitFor(() => true, 10);
    await new Promise((resolve, reject) =>
    {
      const timer = setTimeout(() => reject(new Error('server start timeout')), 4000);
      child.stdout.on('data', (chunk) =>
      {
        if (String(chunk).includes('listening'))
        {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', (code) =>
      {
        clearTimeout(timer);
        reject(new Error('server exited ' + code));
      });
    });

    const room = 'main';
    const editor = await openClient(port, room, 'editor-main', false);
    const mirror = await openClient(port, room, 'mirror-main', true);

    const stroke = {
      id: 'stroke-main-1',
      color: '#f5f5f0',
      width: 2.4,
      type: 'chalk',
      points: [{ x: 5, y: 5 }, { x: 25, y: 30 }]
    };
    editor.ws.send(JSON.stringify({ type: 'stroke', stroke }));
    await waitFor(() => mirror.messages.some((item) => item.type === 'stroke' && item.stroke.id === 'stroke-main-1'), 3000);

    editor.ws.close();
    mirror.ws.close();
  }
  finally
  {
    child.kill('SIGTERM');
  }
});
