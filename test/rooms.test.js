const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sanitizeStroke,
  createRoomHub,
  compareStrokeOrder,
  insertStrokeOrdered,
  MAX_POINTS,
  MAX_ROOM_POINTS
} = require('../lib/rooms');

function makeStroke(id, pointCount, overrides)
{
  const points = [];
  for (let i = 0; i < pointCount; i++)
  {
    points.push({ x: i * 0.5, y: Math.sin(i / 9) * 12 });
  }
  return {
    id,
    color: '#f5f5f0',
    width: 4.6,
    type: 'chalk',
    points,
    ...(overrides || {})
  };
}

test('sanitizeStroke truncates oversized point arrays instead of rejecting', () =>
{
  const stroke = makeStroke('big', MAX_POINTS + 400);
  const clean = sanitizeStroke(stroke);
  assert.ok(clean);
  assert.equal(clean.points.length, MAX_POINTS);
  assert.equal(clean.points[0].x, stroke.points[0].x);
  assert.equal(
    clean.points[clean.points.length - 1].x,
    stroke.points[stroke.points.length - 1].x
  );
});

test('stroke commits survive live floods and return ack to editor', () =>
{
  const hub = createRoomHub();
  const room = hub.join('roomack1', { id: 'editor', role: 'editor', kind: 'ws' });
  assert.ok(room);

  for (let i = 0; i < 120; i++)
  {
    hub.handle(room, { id: 'editor', role: 'editor' }, {
      type: 'live',
      stroke: makeStroke('temp-live', 40)
    });
  }

  const stroke = makeStroke('commit-1', 900);
  const events = hub.handle(room, { id: 'editor', role: 'editor' }, {
    type: 'stroke',
    stroke
  });
  assert.ok(events.some((event) => event.type === 'stroke' && event.stroke.id === 'commit-1'));
  assert.ok(events.some((event) => event.type === 'stroke-ack' && event.id === 'commit-1' && event.only === 'editor'));
  assert.equal(room.strokes.some((item) => item.id === 'commit-1'), true);
});

test('undo history is capped by entry and point budget', () =>
{
  const hub = createRoomHub();
  const room = hub.join('undocap1', { id: 'editor', role: 'editor', kind: 'ws' });
  for (let i = 0; i < 80; i++)
  {
    hub.handle(room, { id: 'editor', role: 'editor' }, {
      type: 'stroke',
      stroke: makeStroke('u-' + i, 800)
    });
  }
  assert.ok(room.undo.length <= 40);
  let undoPoints = 0;
  for (const op of room.undo)
  {
    undoPoints += op.stroke ? op.stroke.points.length : 0;
  }
  assert.ok(undoPoints <= 60000);
  hub.handle(room, { id: 'editor', role: 'editor' }, { type: 'clear' });
  assert.ok(room.undo.length <= 40);
  undoPoints = 0;
  for (const op of room.undo)
  {
    if (op.type === 'clear' || op.type === 'erase')
    {
      for (const stroke of op.strokes || [])
      {
        undoPoints += stroke.points.length;
      }
    }
    else if (op.stroke)
    {
      undoPoints += op.stroke.points.length;
    }
  }
  assert.ok(undoPoints <= 60000);
});

test('disconnect promotes sender live strokes into the room snapshot', () =>
{
  const hub = createRoomHub();
  const editor = { id: 'editor', role: 'editor', kind: 'ws' };
  const mirror = { id: 'mirror', role: 'viewer', kind: 'ws' };
  const room = hub.join('liveown1', editor);
  hub.join('liveown1', mirror);
  hub.handle(room, editor, {
    type: 'live',
    stroke: makeStroke('live-temp', 40)
  });
  assert.equal(room.live.has('live-temp'), true);
  const ended = hub.leave(room, editor);
  assert.equal(room.live.has('live-temp'), false);
  assert.equal(room.strokes.some((stroke) => stroke.id === 'live-temp'), true);
  assert.ok(ended.some((event) => event.type === 'stroke' && event.stroke.id === 'live-temp'));
  const snap = hub.snapshot(room);
  assert.equal(snap.strokes.some((stroke) => stroke.id === 'live-temp'), true);
});

test('room enforces total point budget across strokes', () =>
{
  const hub = createRoomHub();
  const room = hub.join('roomcap1', { id: 'editor', role: 'editor', kind: 'ws' });
  const fat = makeStroke('fat-1', Math.min(MAX_POINTS, 2000));
  let accepted = 0;
  while (accepted < 200)
  {
    const stroke = makeStroke('fat-' + accepted, fat.points.length);
    const events = hub.handle(room, { id: 'editor', role: 'editor' }, { type: 'stroke', stroke });
    if (events.some((event) => event.type === 'stroke-nack'))
    {
      break;
    }
    if (!events.some((event) => event.type === 'stroke'))
    {
      break;
    }
    accepted += 1;
  }
  assert.ok(accepted > 0);
  assert.ok(hub.countRoomPoints(room) <= MAX_ROOM_POINTS);
  const overflow = makeStroke('overflow', fat.points.length);
  const blocked = hub.handle(room, { id: 'editor', role: 'editor' }, { type: 'stroke', stroke: overflow });
  assert.ok(blocked.some((event) => event.type === 'stroke-nack' && event.reason === 'limit'));
});

test('sanitizeStroke preserves finite client draw seq', () =>
{
  const clean = sanitizeStroke(makeStroke('seq-1', 3, { seq: 42.9 }));
  assert.equal(clean.seq, 42);
  const dropped = sanitizeStroke(makeStroke('seq-2', 3, { seq: -1 }));
  assert.equal(dropped.seq, undefined);
});

test('out-of-order commits sort by seq and undo is strict LIFO', () =>
{
  const hub = createRoomHub();
  const editor = { id: 'editor', role: 'editor', kind: 'ws' };
  const room = hub.join('lifo1', editor);

  // Arrive as C, A, B — opposite of draw order A(1), B(2), C(3).
  hub.handle(room, editor, {
    type: 'stroke',
    stroke: makeStroke('c', 4, { seq: 3 })
  });
  hub.handle(room, editor, {
    type: 'stroke',
    stroke: makeStroke('a', 4, { seq: 1 })
  });
  hub.handle(room, editor, {
    type: 'stroke',
    stroke: makeStroke('b', 4, { seq: 2 })
  });

  assert.deepEqual(room.strokes.map((stroke) => stroke.id), ['a', 'b', 'c']);
  assert.deepEqual(room.strokes.map((stroke) => stroke.seq), [1, 2, 3]);

  const undoC = hub.handle(room, editor, { type: 'undo' });
  assert.equal(room.strokes.map((stroke) => stroke.id).join(','), 'a,b');
  assert.ok(undoC.some((event) => event.type === 'history' && event.strokes.every((stroke) => stroke.id !== 'c')));

  const undoB = hub.handle(room, editor, { type: 'undo' });
  assert.equal(room.strokes.map((stroke) => stroke.id).join(','), 'a');
  assert.ok(undoB.some((event) => event.type === 'history'));

  hub.handle(room, editor, { type: 'undo' });
  assert.equal(room.strokes.length, 0);
});

test('insertStrokeOrdered keeps stable draw order under reshuffles', () =>
{
  const strokes = [];
  insertStrokeOrdered(strokes, makeStroke('b', 2, { seq: 2 }));
  insertStrokeOrdered(strokes, makeStroke('c', 2, { seq: 3 }));
  insertStrokeOrdered(strokes, makeStroke('a', 2, { seq: 1 }));
  assert.deepEqual(strokes.map((stroke) => stroke.id), ['a', 'b', 'c']);
  assert.ok(compareStrokeOrder(strokes[0], strokes[1]) < 0);
});

test('duplicate stroke commits rebroadcast the durable stroke to mirrors', () =>
{
  const hub = createRoomHub();
  const editor = { id: 'editor', role: 'editor', kind: 'ws' };
  const room = hub.join('dup1', editor);
  const stroke = makeStroke('ink-1', 12, { seq: 1 });
  const first = hub.handle(room, editor, { type: 'stroke', stroke });
  assert.ok(first.some((event) => event.type === 'stroke' && event.stroke.id === 'ink-1'));
  assert.ok(first.some((event) => event.type === 'stroke-ack' && event.id === 'ink-1'));

  const retry = hub.handle(room, editor, { type: 'stroke', stroke });
  assert.ok(
    retry.some((event) => event.type === 'stroke' && event.stroke.id === 'ink-1' && event.except === 'editor'),
    'retry must rebroadcast stroke so mirrors that missed the first event recover'
  );
  assert.ok(retry.some((event) => event.type === 'stroke-ack' && event.only === 'editor'));
  assert.equal(retry.filter((event) => event.type === 'stroke').length, 1);
});

test('stroke is emitted before live-end and late live cannot revive after commit', () =>
{
  const hub = createRoomHub();
  const editor = { id: 'editor', role: 'editor', kind: 'ws' };
  const room = hub.join('order1', editor);
  const partial = makeStroke('ink-2', 2, { seq: 1 });
  hub.handle(room, editor, { type: 'live', stroke: partial });
  assert.equal(room.live.has('ink-2'), true);

  const full = makeStroke('ink-2', 20, { seq: 1 });
  const events = hub.handle(room, editor, { type: 'stroke', stroke: full });
  const types = events.map((event) => event.type);
  assert.ok(types.indexOf('stroke') < types.indexOf('live-end'));
  assert.equal(room.live.has('ink-2'), false);
  assert.equal(room.strokes[0].points.length, 20);

  const lateLive = hub.handle(room, editor, { type: 'live', stroke: partial });
  assert.equal(lateLive.length, 0);
  assert.equal(room.live.has('ink-2'), false);
});

test('resync returns a full snapshot to viewers', () =>
{
  const hub = createRoomHub();
  const editor = { id: 'editor', role: 'editor', kind: 'ws' };
  const viewer = { id: 'viewer', role: 'viewer', kind: 'ws' };
  const room = hub.join('resync1', editor);
  hub.join('resync1', viewer);
  hub.handle(room, editor, { type: 'stroke', stroke: makeStroke('a', 4, { seq: 1 }) });
  const events = hub.handle(room, viewer, { type: 'resync' });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'snapshot');
  assert.equal(events[0].only, 'viewer');
  assert.equal(events[0].strokes.length, 1);
  assert.ok(events[0].rev >= 1);
});

test('resync is rate-limited per client', () =>
{
  const hub = createRoomHub();
  const viewer = { id: 'viewer', role: 'viewer', kind: 'ws' };
  const room = hub.join('resync2', viewer);
  assert.equal(hub.handle(room, viewer, { type: 'resync' }).length, 1);
  assert.equal(hub.handle(room, viewer, { type: 'resync' }).length, 0);
});

test('stroke replay fanout is capped under rapid duplicate commits', () =>
{
  const hub = createRoomHub();
  const editor = { id: 'editor', role: 'editor', kind: 'ws' };
  const room = hub.join('replay1', editor);
  const stroke = makeStroke('ink-r', 8, { seq: 1 });
  hub.handle(room, editor, { type: 'stroke', stroke });
  let broadcasts = 0;
  for (let i = 0; i < 40; i++)
  {
    const events = hub.handle(room, editor, { type: 'stroke', stroke });
    if (events.some((event) => event.type === 'stroke'))
    {
      broadcasts += 1;
    }
    assert.ok(events.some((event) => event.type === 'stroke-ack'));
  }
  assert.ok(broadcasts <= 12);
  assert.ok(broadcasts >= 1);
});

test('default main room stays joinable when guest rooms fill the cap', () =>
{
  const hub = createRoomHub();
  const { MAX_ROOMS } = require('../lib/rooms');
  for (let i = 0; i < MAX_ROOMS; i++)
  {
    const roomId = ('room' + i).slice(0, 12);
    const client = { id: 'c' + i, role: 'editor', kind: 'ws' };
    const room = hub.join(roomId, client);
    if (!room)
    {
      break;
    }
    hub.leave(room, client);
  }
  assert.ok(hub.rooms.size >= MAX_ROOMS || hub.rooms.size > 0);
  const main = hub.join('main', { id: 'owner', role: 'editor', kind: 'ws' });
  assert.ok(main);
  assert.equal(main.id, 'main');
});
