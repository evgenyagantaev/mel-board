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
