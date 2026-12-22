const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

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

async function startServer()
{
  const port = 3900 + Math.floor(Math.random() * 200);
  const dataDir = path.join(require('node:os').tmpdir(), 'mel-sync-' + port + '-' + process.pid);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), MEL_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe']
  });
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
  return { port, child };
}

async function putSnapshot(port, room, clientId, opts)
{
  const empty = !!(opts && opts.empty);
  const res = await fetch('http://127.0.0.1:' + port + '/api/snapshot?room=' + encodeURIComponent(room), {
    method: 'PUT',
    headers: {
      'Content-Type': empty ? 'application/octet-stream' : 'image/png',
      'X-Client-Id': clientId,
      'X-Board-Width': String((opts && opts.width) || 100),
      'X-Board-Height': String((opts && opts.height) || 80),
      'X-Empty': empty ? '1' : '0'
    },
    body: empty ? new Uint8Array(0) : TINY_PNG
  });
  const body = await res.json();
  return { res, body };
}

test('health endpoints stay healthy', async () =>
{
  const { port, child } = await startServer();
  try
  {
    const a = await fetch('http://127.0.0.1:' + port + '/health');
    const b = await fetch('http://127.0.0.1:' + port + '/api/health');
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.deepEqual(await a.json(), { ok: true });
    assert.deepEqual(await b.json(), { ok: true });
  }
  finally
  {
    child.kill('SIGTERM');
  }
});

test('snapshot upload increments version and image download returns bytes', async () =>
{
  const { port, child } = await startServer();
  try
  {
    const first = await putSnapshot(port, 'main', 'editor-1', { width: 640, height: 480 });
    assert.equal(first.res.status, 200);
    assert.equal(first.body.ok, true);
    assert.equal(first.body.version, 1);

    const metaRes = await fetch('http://127.0.0.1:' + port + '/api/snapshot/meta?room=main');
    assert.equal(metaRes.headers.get('cache-control'), 'no-store');
    const meta = await metaRes.json();
    assert.equal(meta.version, 1);
    assert.equal(meta.senderId, 'editor-1');
    assert.equal(meta.empty, false);

    const imgRes = await fetch('http://127.0.0.1:' + port + '/api/snapshot/image?room=main&v=1');
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('cache-control'), 'no-store');
    const bytes = Buffer.from(await imgRes.arrayBuffer());
    assert.ok(bytes.length >= 8);
    assert.equal(bytes[0], 0x89);

    const second = await putSnapshot(port, 'main', 'editor-1', { width: 641, height: 481 });
    assert.equal(second.body.version, 2);
  }
  finally
  {
    child.kill('SIGTERM');
  }
});

test('empty clear returns 204 for image and bumps version', async () =>
{
  const { port, child } = await startServer();
  try
  {
    await putSnapshot(port, 'cleara1', 'editor-1', {});
    const cleared = await putSnapshot(port, 'cleara1', 'editor-1', { empty: true });
    assert.equal(cleared.body.version, 2);
    const meta = await (await fetch('http://127.0.0.1:' + port + '/api/snapshot/meta?room=cleara1')).json();
    assert.equal(meta.empty, true);
    const imgRes = await fetch('http://127.0.0.1:' + port + '/api/snapshot/image?room=cleara1&v=2');
    assert.equal(imgRes.status, 204);
  }
  finally
  {
    child.kill('SIGTERM');
  }
});

test('SSE pushes snapshot-updated events to room listeners', async () =>
{
  const { port, child } = await startServer();
  let req;
  try
  {
    const events = [];
    let buffer = '';
    await new Promise((resolve, reject) =>
    {
      req = http.get(
        'http://127.0.0.1:' + port + '/api/stream?room=sse1&client=mirror-1',
        (res) =>
        {
          res.setEncoding('utf8');
          res.on('data', (chunk) =>
          {
            buffer += chunk;
            const parts = buffer.split('\n\n');
            buffer = parts.pop() || '';
            for (const part of parts)
            {
              const line = part.split('\n').find((row) => row.startsWith('data: '));
              if (!line)
              {
                continue;
              }
              try
              {
                events.push(JSON.parse(line.slice(6)));
              }
              catch (_err)
              {
              }
            }
            if (events.some((item) => item.type === 'snapshot-meta'))
            {
              resolve();
            }
          });
          res.on('error', reject);
        }
      );
      req.on('error', reject);
      setTimeout(() => reject(new Error('sse open timeout')), 3000);
    });
    await putSnapshot(port, 'sse1', 'editor-2', {});
    await waitFor(() => events.some((item) => item.type === 'snapshot-updated' && item.version === 1), 3000);
    const updated = events.find((item) => item.type === 'snapshot-updated');
    assert.equal(updated.senderId, 'editor-2');
    assert.equal(updated.empty, false);
  }
  finally
  {
    if (req)
    {
      req.destroy();
    }
    child.kill('SIGTERM');
  }
});

test('POST snapshot works as an alias for PUT', async () =>
{
  const { port, child } = await startServer();
  try
  {
    const res = await fetch('http://127.0.0.1:' + port + '/api/snapshot?room=post1', {
      method: 'POST',
      headers: {
        'Content-Type': 'image/png',
        'X-Client-Id': 'poster',
        'X-Board-Width': '12',
        'X-Board-Height': '8',
        'X-Empty': '0'
      },
      body: TINY_PNG
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.version, 1);
  }
  finally
  {
    child.kill('SIGTERM');
  }
});
