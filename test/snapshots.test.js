const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSnapshotHub, DEFAULT_ROOM, MAX_IMAGE_BYTES } = require('../lib/snapshots');

// 1x1 PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function tempHub()
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mel-snap-'));
  return createSnapshotHub({ dataDir: dir });
}

test('putSnapshot increments version and stores image bytes', () =>
{
  const hub = tempHub();
  const first = hub.putSnapshot('main', {
    senderId: 'tablet-1',
    empty: false,
    width: 800,
    height: 600,
    buffer: TINY_PNG,
    mimeType: 'image/png'
  });
  assert.equal(first.ok, true);
  assert.equal(first.version, 1);
  assert.equal(first.event.type, 'snapshot-updated');
  assert.equal(first.event.senderId, 'tablet-1');
  assert.equal(first.event.empty, false);

  const meta = hub.getMeta('main');
  assert.equal(meta.version, 1);
  assert.equal(meta.empty, false);
  assert.equal(meta.width, 800);

  const image = hub.getImage('main');
  assert.equal(image.empty, false);
  assert.ok(Buffer.compare(image.buffer, TINY_PNG) === 0);

  const second = hub.putSnapshot('main', {
    senderId: 'tablet-1',
    empty: false,
    width: 810,
    height: 610,
    buffer: TINY_PNG,
    mimeType: 'image/png'
  });
  assert.equal(second.version, 2);
});

test('empty clear marks snapshot empty and returns no image bytes', () =>
{
  const hub = tempHub();
  hub.putSnapshot('board1', {
    senderId: 'a',
    empty: false,
    width: 10,
    height: 10,
    buffer: TINY_PNG,
    mimeType: 'image/png'
  });
  const cleared = hub.putSnapshot('board1', {
    senderId: 'a',
    empty: true
  });
  assert.equal(cleared.version, 2);
  assert.equal(cleared.event.empty, true);
  const image = hub.getImage('board1');
  assert.equal(image.empty, true);
  assert.equal(image.buffer, null);
});

test('rejects oversized images and missing client id', () =>
{
  const hub = tempHub();
  const big = Buffer.alloc(MAX_IMAGE_BYTES + 1, 1);
  const tooBig = hub.putSnapshot('main', {
    senderId: 'a',
    empty: false,
    buffer: big,
    mimeType: 'image/png'
  });
  assert.equal(tooBig.error, 'too_large');

  const noClient = hub.putSnapshot('main', {
    senderId: '',
    empty: true
  });
  assert.equal(noClient.error, 'bad_client');
});

test('default room constant is main and invalid rooms are rejected', () =>
{
  assert.equal(DEFAULT_ROOM, 'main');
  const hub = tempHub();
  assert.equal(hub.normalizeRoomId('MAIN'), 'main');
  assert.equal(hub.normalizeRoomId('bad!'), null);
  assert.equal(hub.putSnapshot('x', { senderId: 'a', empty: true }).error, 'bad_room');
});

test('subscribe tracks listeners for SSE fanout', () =>
{
  const hub = tempHub();
  const client = { id: 'mirror-1', res: null };
  const meta = hub.subscribe('main', client);
  assert.equal(meta.room, 'main');
  assert.equal(hub.listListeners('main').length, 1);
  hub.unsubscribe('main', client);
  assert.equal(hub.listListeners('main').length, 0);
});
