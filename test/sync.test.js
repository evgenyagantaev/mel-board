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

test('reconnect snapshot keeps every stroke from three multi-stroke formulas', async () =>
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

    const room = 'reload1';
    const editor = await openClient(port, room, 'editor-reload', false);
    const expectedIds = [];

    function curvedStroke(id, pointCount, ox, oy)
    {
      const points = [];
      for (let i = 0; i < pointCount; i++)
      {
        const t = i / Math.max(1, pointCount - 1);
        points.push({
          x: ox + i * 0.4 + Math.sin(i / 5) * 9,
          y: oy + Math.cos(i / 4) * 12 + t * 6
        });
      }
      return {
        id,
        color: '#f5f5f0',
        width: 4.6,
        type: 'chalk',
        points
      };
    }

    // Three formula-like lines with mixed long letters and tiny marks.
    const lines = [
      ['e', 'eq', 'm', 'c', '2'],
      ['S', 'lp', 'q', 'rp', 'eq2', 'int', 'L', 'lp2', 'qd', 'cm1', 'q2', 'cm2', 't', 'rp2', 'd', 't2'],
      ['q3', 'lp3', 't1', 'rp3', 'eq3', 'q4', 'lp4', 't2b', 'rp4', 'eq4', 'zero']
    ];
    let lineIndex = 0;
    for (const line of lines)
    {
      let glyph = 0;
      for (const name of line)
      {
        const long = name.length > 2 || 'eSmLcLqdqS'.includes(name[0]);
        const count = long ? 160 + (glyph % 5) * 20 : 2 + (glyph % 2);
        const stroke = curvedStroke(
          'f' + lineIndex + '-' + name,
          count,
          glyph * 28,
          lineIndex * 70
        );
        expectedIds.push(stroke.id);
        if (count > 8)
        {
          // Simulate a dropped final commit: only live reaches the server for some glyphs.
          const dropCommit = glyph % 4 === 1;
          for (let step = 1; step <= 5; step++)
          {
            editor.ws.send(JSON.stringify({
              type: 'live',
              stroke: {
                ...stroke,
                points: stroke.points.slice(0, Math.max(2, Math.floor((stroke.points.length * step) / 5)))
              }
            }));
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          if (!dropCommit)
          {
            editor.ws.send(JSON.stringify({ type: 'stroke', stroke }));
          }
          // else: leave only in room.live — reboot/leave must still persist it
        }
        else
        {
          editor.ws.send(JSON.stringify({ type: 'stroke', stroke }));
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        glyph += 1;
      }
      lineIndex += 1;
    }

    await new Promise((resolve) => setTimeout(resolve, 300));
    editor.ws.close();
    await new Promise((resolve) => setTimeout(resolve, 250));

    const reloaded = await openClient(port, room, 'editor-reloaded', false);
    const snapshot = reloaded.messages.find((msg) => msg.type === 'snapshot');
    assert.ok(snapshot);
    const gotIds = new Set(snapshot.strokes.map((stroke) => stroke.id));
    const missing = expectedIds.filter((id) => !gotIds.has(id));
    assert.deepEqual(missing, [], 'missing strokes after reconnect: ' + missing.join(','));
    assert.equal(snapshot.strokes.length >= expectedIds.length, true);

    reloaded.ws.close();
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

test('SSE fallback syncs strokes and undo between two HTTP clients', async () =>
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

    const room = 'ssefall1';
    const editorId = 'sse-editor';
    const mirrorId = 'sse-mirror';
    const mirrorMsgs = [];

    const editorStream = await fetch('http://127.0.0.1:' + port + '/api/stream?room=' + room + '&client=' + editorId);
    assert.equal(editorStream.ok, true);
    const mirrorStream = await fetch(
      'http://127.0.0.1:' + port + '/api/stream?room=' + room + '&clientId=' + mirrorId + '&view=1'
    );
    assert.equal(mirrorStream.ok, true);

    const mirrorReader = mirrorStream.body.getReader();
    const mirrorDecoder = new TextDecoder();
    let mirrorBuf = '';
    const mirrorPump = (async () =>
    {
      while (true)
      {
        const { done, value } = await mirrorReader.read();
        if (done)
        {
          break;
        }
        mirrorBuf += mirrorDecoder.decode(value, { stream: true });
        const chunks = mirrorBuf.split('\n\n');
        mirrorBuf = chunks.pop() || '';
        for (const chunk of chunks)
        {
          const line = chunk.split('\n').find((row) => row.startsWith('data: '));
          if (!line)
          {
            continue;
          }
          try
          {
            mirrorMsgs.push(JSON.parse(line.slice(6)));
          }
          catch (_err)
          {
          }
        }
      }
    })();

    await waitFor(() => mirrorMsgs.some((msg) => msg.type === 'snapshot'), 3000);

    async function post(client, message)
    {
      const res = await fetch('http://127.0.0.1:' + port + '/api/message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room, client, message })
      });
      assert.equal(res.ok, true);
    }

    const stroke = {
      id: 'sse-stroke-1',
      color: '#66d9ff',
      width: 4.6,
      type: 'chalk',
      points: [{ x: 1, y: 2 }, { x: 8, y: 9 }, { x: 14, y: 3 }]
    };
    await post(editorId, { type: 'stroke', stroke });
    await waitFor(() => mirrorMsgs.some((msg) => msg.type === 'stroke' && msg.stroke.id === 'sse-stroke-1'), 3000);

    await post(editorId, { type: 'undo' });
    await waitFor(() => mirrorMsgs.some((msg) => msg.type === 'history' && Array.isArray(msg.strokes) && msg.strokes.length === 0), 3000);

    try
    {
      await mirrorReader.cancel();
    }
    catch (_err)
    {
    }
    if (editorStream.body)
    {
      try
      {
        await editorStream.body.cancel();
      }
      catch (_err)
      {
      }
    }
    await Promise.race([mirrorPump.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 50))]);
  }
  finally
  {
    child.kill('SIGTERM');
  }
});

test('rapid undo stack removes strokes one by one over WS', async () =>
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

    const room = 'undofast1';
    const editor = await openClient(port, room, 'editor-undo', false);
    const mirror = await openClient(port, room, 'mirror-undo', true);

    for (let i = 0; i < 5; i++)
    {
      editor.ws.send(JSON.stringify({
        type: 'stroke',
        stroke: {
          id: 'u-' + i,
          seq: i + 1,
          color: '#f5f5f0',
          width: 4.6,
          type: 'chalk',
          points: [{ x: i, y: i }, { x: i + 4, y: i + 2 }]
        }
      }));
    }
    await waitFor(() => mirror.messages.filter((msg) => msg.type === 'stroke').length >= 5, 4000);

    for (let i = 0; i < 5; i++)
    {
      editor.ws.send(JSON.stringify({ type: 'undo' }));
    }
    await waitFor(() =>
    {
      const histories = mirror.messages.filter((msg) => msg.type === 'history');
      return histories.some((msg) => msg.strokes.length === 0);
    }, 4000);

    editor.ws.close();
    mirror.ws.close();
  }
  finally
  {
    child.kill('SIGTERM');
  }
});

test('stroke commit retry rebroadcasts to a mirror that missed the first event', async () =>
{
  const port = 3900 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try
  {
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

    const room = 'retrycast1';
    const editor = await openClient(port, room, 'editor-retry', false);
    const mirror = await openClient(port, room, 'mirror-retry', true);

    const stroke = {
      id: 'missed-1',
      seq: 1,
      color: '#f5f5f0',
      width: 4.6,
      type: 'chalk',
      points: [{ x: 1, y: 1 }, { x: 8, y: 4 }, { x: 14, y: 2 }, { x: 20, y: 9 }]
    };
    editor.ws.send(JSON.stringify({ type: 'stroke', stroke }));
    await waitFor(() => mirror.messages.some((msg) => msg.type === 'stroke' && msg.stroke.id === 'missed-1'), 3000);

    // Simulate a mirror that never got the first broadcast: clear local view, then
    // rely on the editor's idempotent retry to rebroadcast the durable stroke.
    mirror.messages.length = 0;
    editor.ws.send(JSON.stringify({ type: 'stroke', stroke }));
    await waitFor(() => mirror.messages.some((msg) => msg.type === 'stroke' && msg.stroke.id === 'missed-1' && msg.stroke.points.length === 4), 3000);

    editor.ws.close();
    mirror.ws.close();
  }
  finally
  {
    child.kill('SIGTERM');
  }
});

test('resync fills a mirror that only saw a truncated live preview', async () =>
{
  const port = 3900 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try
  {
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

    const room = 'livetrunc1';
    const editor = await openClient(port, room, 'editor-trunc', false);
    const mirror = await openClient(port, room, 'mirror-trunc', true);

    const id = 'paren-1';
    editor.ws.send(JSON.stringify({
      type: 'live',
      stroke: {
        id,
        seq: 1,
        color: '#f5f5f0',
        width: 4.6,
        type: 'chalk',
        points: [{ x: 0, y: 0 }, { x: 1, y: 1 }]
      }
    }));
    await waitFor(() => mirror.messages.some((msg) => msg.type === 'live' && msg.stroke.id === id), 3000);

    const fullPoints = [];
    for (let i = 0; i < 30; i++)
    {
      fullPoints.push({ x: i, y: Math.sin(i / 4) * 8 });
    }
    editor.ws.send(JSON.stringify({
      type: 'stroke',
      stroke: {
        id,
        seq: 1,
        color: '#f5f5f0',
        width: 4.6,
        type: 'chalk',
        points: fullPoints
      }
    }));
    await waitFor(() => mirror.messages.some((msg) => msg.type === 'stroke' && msg.stroke.id === id), 3000);

    // Drop the durable stroke event on the mirror (as if the frame was lost) and
    // keep only the truncated live — then resync must restore the full path.
    // Mutate in place: reassigning mirror.messages would detach the WS push target.
    for (let i = mirror.messages.length - 1; i >= 0; i--)
    {
      const msg = mirror.messages[i];
      if (msg.type === 'stroke' && msg.stroke && msg.stroke.id === id)
      {
        mirror.messages.splice(i, 1);
      }
    }
    const before = mirror.messages.length;
    mirror.ws.send(JSON.stringify({ type: 'resync' }));
    await waitFor(() =>
    {
      const snaps = mirror.messages.slice(before).filter((msg) => msg.type === 'snapshot');
      return snaps.some((msg) => msg.strokes.some((stroke) => stroke.id === id && stroke.points.length === 30));
    }, 3000);

    editor.ws.close();
    mirror.ws.close();
  }
  finally
  {
    child.kill('SIGTERM');
  }
});

test('rapid consecutive strokes all reach the mirror over WS', async () =>
{
  const port = 3900 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try
  {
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

    const room = 'rapid1';
    const editor = await openClient(port, room, 'editor-rapid', false);
    const mirror = await openClient(port, room, 'mirror-rapid', true);

    const ids = [];
    for (let i = 0; i < 12; i++)
    {
      const id = 'r-' + i;
      ids.push(id);
      editor.ws.send(JSON.stringify({
        type: 'live',
        stroke: {
          id,
          seq: i + 1,
          color: '#f5f5f0',
          width: 4.6,
          type: 'chalk',
          points: [{ x: i, y: 0 }, { x: i + 1, y: 1 }]
        }
      }));
      editor.ws.send(JSON.stringify({
        type: 'stroke',
        stroke: {
          id,
          seq: i + 1,
          color: '#f5f5f0',
          width: 4.6,
          type: 'chalk',
          points: [{ x: i, y: 0 }, { x: i + 2, y: 3 }, { x: i + 4, y: 1 }, { x: i + 6, y: 5 }]
        }
      }));
    }

    await waitFor(() =>
    {
      const got = new Set(
        mirror.messages
          .filter((msg) => msg.type === 'stroke')
          .map((msg) => msg.stroke.id)
      );
      return ids.every((id) => got.has(id));
    }, 5000);

    const byId = new Map();
    for (const msg of mirror.messages)
    {
      if (msg.type === 'stroke')
      {
        byId.set(msg.stroke.id, msg.stroke.points.length);
      }
    }
    for (const id of ids)
    {
      assert.equal(byId.get(id), 4);
    }

    editor.ws.close();
    mirror.ws.close();
  }
  finally
  {
    child.kill('SIGTERM');
  }
});

test('undo is LIFO by draw seq even when commits arrive out of order', async () =>
{
  const port = 3900 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try
  {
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

    const room = 'undolifo1';
    const editor = await openClient(port, room, 'editor-lifo', false);
    const mirror = await openClient(port, room, 'mirror-lifo', true);

    // Draw order A → B → C, but commit arrival C → A → B (retry / race).
    const payloads = [
      { id: 'stroke-c', seq: 3 },
      { id: 'stroke-a', seq: 1 },
      { id: 'stroke-b', seq: 2 }
    ];
    for (const item of payloads)
    {
      editor.ws.send(JSON.stringify({
        type: 'stroke',
        stroke: {
          id: item.id,
          seq: item.seq,
          color: '#f5f5f0',
          width: 4.6,
          type: 'chalk',
          points: [{ x: item.seq, y: 0 }, { x: item.seq + 3, y: 2 }]
        }
      }));
    }
    await waitFor(() => mirror.messages.filter((msg) => msg.type === 'stroke').length >= 3, 4000);

    const expectedRemoval = ['stroke-c', 'stroke-b', 'stroke-a'];
    for (const id of expectedRemoval)
    {
      const before = mirror.messages.length;
      editor.ws.send(JSON.stringify({ type: 'undo' }));
      await waitFor(() =>
      {
        const histories = mirror.messages.slice(before).filter((msg) => msg.type === 'history');
        if (!histories.length)
        {
          return false;
        }
        const latest = histories[histories.length - 1];
        return !latest.strokes.some((stroke) => stroke.id === id);
      }, 4000);
    }

    await waitFor(() =>
    {
      const histories = mirror.messages.filter((msg) => msg.type === 'history');
      return histories.some((msg) => msg.strokes.length === 0);
    }, 2000);

    editor.ws.close();
    mirror.ws.close();
  }
  finally
  {
    child.kill('SIGTERM');
  }
});
