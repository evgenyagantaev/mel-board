const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sanitizeStroke,
  createRoomHub,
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
