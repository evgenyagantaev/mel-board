const test = require('node:test');
const assert = require('node:assert/strict');
const Geo = require('../lib/geometry');

test('pinch zoom stays anchored and pans with the midpoint', () =>
{
  const start = { panX: 100, panY: 80, scale: 1 };
  const prevMid = { x: 200, y: 180 };
  const nextMid = { x: 240, y: 210 };
  const world = Geo.screenToWorld(prevMid.x, prevMid.y, start.panX, start.panY, start.scale);
  const next = Geo.applyPinch(start.panX, start.panY, start.scale, prevMid, nextMid, 80, 160);

  assert.equal(next.scale, 2);
  const mapped = Geo.worldToScreen(world.x, world.y, next.panX, next.panY, next.scale);
  assert.ok(Math.abs(mapped.x - nextMid.x) < 1e-9);
  assert.ok(Math.abs(mapped.y - nextMid.y) < 1e-9);
});

test('zoom is clamped between 0.02 and 8', () =>
{
  assert.equal(Geo.MIN_SCALE, 0.02);
  assert.equal(Geo.MAX_SCALE, 8);
  assert.equal(Geo.clampScale(0.01), 0.02);
  assert.equal(Geo.clampScale(0.02), 0.02);
  assert.equal(Geo.clampScale(20), 8);
  const zoomed = Geo.zoomAt(0, 0, 5, 10, 10, 40);
  assert.equal(zoomed.scale, 8);
  assert.equal(Geo.formatZoomPercent(0.02), '2%');
  assert.equal(Geo.formatZoomPercent(0.025), '3%');
  assert.equal(Geo.formatZoomPercent(1), '100%');
});

test('fit all can zoom out below former 25% floor for huge boards', () =>
{
  const bounds = { minX: 0, minY: 0, maxX: 20000, maxY: 12000 };
  const fitted = Geo.fitBounds(bounds, 800, 600, 40);
  assert.ok(fitted.scale < 0.25);
  assert.ok(fitted.scale >= Geo.MIN_SCALE);
  assert.ok(fitted.scale <= 0.05);
});

test('adaptive grid spacing grows when zoomed far out', () =>
{
  assert.equal(Geo.adaptiveGridSpacing(1, 32), 32);
  assert.ok(Geo.adaptiveGridSpacing(0.02, 32) >= 1024);
  assert.ok(Geo.adaptiveGridSpacing(0.02, 32) * 0.02 >= 16);
});

test('grid percent maps to world size; render step thins by 2^n when zoomed out', () =>
{
  assert.equal(Geo.GRID_UNIT_100, 256);
  assert.equal(Geo.clampGridPercent(0), 5);
  assert.equal(Geo.clampGridPercent(100), 100);
  assert.equal(Geo.clampGridPercent(203), 200);
  assert.equal(Geo.clampGridPercent(97), 95);
  assert.equal(Geo.gridSizeFromPercent(100), 256);
  assert.equal(Geo.gridSizeFromPercent(50), 128);
  assert.equal(Geo.gridSizeFromPercent(200), 512);
  assert.equal(Geo.gridSizeFromPercent(5), 12.8);
  assert.equal(Geo.gridRenderStep(256, 1, 8), 256);
  // 256 * 0.02 = 5.12px < 8 → step 512.
  assert.equal(Geo.gridRenderStep(256, 0.02, 8), 512);
  const far = Geo.gridRenderStep(12.8, 0.02, 8);
  assert.ok(far >= 12.8);
  assert.ok(Math.abs((far / 12.8) % 1) < 1e-9);
  assert.ok(far * 0.02 >= 8);
});

test('nascent stroke is cancelled for a quick second finger', () =>
{
  assert.equal(Geo.shouldCancelNascentStroke(1000, 1050, 40, 8), true);
  assert.equal(Geo.shouldCancelNascentStroke(1000, 1200, 4, 8), true);
  assert.equal(Geo.shouldCancelNascentStroke(1000, 1200, 40, 2), true);
  assert.equal(Geo.shouldCancelNascentStroke(1000, 1200, 40, 8), false);
});

test('simplifyForSync keeps endpoints and caps point count', () =>
{
  const points = [];
  for (let i = 0; i < 1200; i++)
  {
    points.push({ x: i, y: Math.sin(i / 12) * 40 });
  }
  const simplified = Geo.simplifyForSync(points, 1.2, 200);
  assert.ok(simplified.length <= 200);
  assert.ok(simplified.length >= 2);
  assert.equal(simplified[0].x, points[0].x);
  assert.equal(simplified[simplified.length - 1].x, points[points.length - 1].x);
});

test('high RDP epsilon collapses shallow handwriting curves to two points', () =>
{
  const points = [];
  for (let i = 0; i < 80; i++)
  {
    points.push({ x: i * 0.15, y: Math.sin(i) * 0.4 });
  }
  const collapsed = Geo.simplifyForSync(points, 0.8, 480);
  assert.equal(collapsed.length, 2);
  // Sync path must not use this aggressive epsilon for wire strokes.
  const gentle = Geo.simplifyForSync(points, 0.15, 2500);
  assert.ok(gentle.length > 10);
});

test('fit all keeps content inside the viewport', () =>
{
  const bounds = { minX: -100, minY: -50, maxX: 300, maxY: 150 };
  const fitted = Geo.fitBounds(bounds, 800, 600, 40);
  const a = Geo.worldToScreen(bounds.minX, bounds.minY, fitted.panX, fitted.panY, fitted.scale);
  const b = Geo.worldToScreen(bounds.maxX, bounds.maxY, fitted.panX, fitted.panY, fitted.scale);
  assert.ok(a.x >= 39);
  assert.ok(a.y >= 39);
  assert.ok(b.x <= 761);
  assert.ok(b.y <= 561);
});
