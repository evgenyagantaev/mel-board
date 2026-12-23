(function (root)
{
  const MIN_SCALE = 0.02;
  const MAX_SCALE = 8;
  const NASCENT_MS = 80;
  const NASCENT_MOVE_PX = 14;

  function clampScale(scale)
  {
    if (!Number.isFinite(scale))
    {
      return 1;
    }
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
  }

  function screenToWorld(sx, sy, panX, panY, scale)
  {
    return {
      x: (sx - panX) / scale,
      y: (sy - panY) / scale
    };
  }

  function worldToScreen(wx, wy, panX, panY, scale)
  {
    return {
      x: wx * scale + panX,
      y: wy * scale + panY
    };
  }

  function zoomAt(panX, panY, scale, screenX, screenY, nextScale)
  {
    const world = screenToWorld(screenX, screenY, panX, panY, scale);
    const clamped = clampScale(nextScale);
    return {
      scale: clamped,
      panX: screenX - world.x * clamped,
      panY: screenY - world.y * clamped
    };
  }

  function applyPinch(panX, panY, scale, prevMid, nextMid, prevDist, nextDist)
  {
    const safePrev = prevDist > 0.001 ? prevDist : 0.001;
    const world = screenToWorld(prevMid.x, prevMid.y, panX, panY, scale);
    const nextScale = clampScale(scale * (nextDist / safePrev));
    return {
      scale: nextScale,
      panX: nextMid.x - world.x * nextScale,
      panY: nextMid.y - world.y * nextScale
    };
  }

  function midpoint(a, b)
  {
    return {
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2
    };
  }

  function distance(a, b)
  {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    return Math.hypot(dx, dy);
  }

  function shouldCancelNascentStroke(startedAt, now, movedPx, pointCount)
  {
    if (now - startedAt <= NASCENT_MS)
    {
      return true;
    }
    if (movedPx < NASCENT_MOVE_PX)
    {
      return true;
    }
    if (pointCount <= 2)
    {
      return true;
    }
    return false;
  }

  function strokeBounds(strokes)
  {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let found = false;

    for (const stroke of strokes)
    {
      const pad = (stroke.width || 0) / 2;
      for (const point of stroke.points || [])
      {
        found = true;
        minX = Math.min(minX, point.x - pad);
        minY = Math.min(minY, point.y - pad);
        maxX = Math.max(maxX, point.x + pad);
        maxY = Math.max(maxY, point.y + pad);
      }
    }

    if (!found)
    {
      return null;
    }

    return { minX, minY, maxX, maxY };
  }

  function fitBounds(bounds, viewW, viewH, padding)
  {
    const pad = padding == null ? 48 : padding;
    const width = Math.max(1, bounds.maxX - bounds.minX);
    const height = Math.max(1, bounds.maxY - bounds.minY);
    const scale = clampScale(Math.min(
      (viewW - pad * 2) / width,
      (viewH - pad * 2) / height
    ));
    const cx = (bounds.minX + bounds.maxX) / 2;
    const cy = (bounds.minY + bounds.maxY) / 2;
    return {
      scale,
      panX: viewW / 2 - cx * scale,
      panY: viewH / 2 - cy * scale
    };
  }

  // Keep grid dots ~16–48px apart on screen so far zoom-out never moirés.
  function adaptiveGridSpacing(scale, base)
  {
    const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
    let spacing = base == null ? 32 : base;
    if (!(spacing > 0))
    {
      spacing = 32;
    }
    while (spacing * safeScale < 16)
    {
      spacing *= 2;
    }
    while (spacing > 32 && spacing * safeScale > 48)
    {
      spacing /= 2;
    }
    return spacing;
  }

  // 100% cell size = 256 world units; UI uses percent 5–200 step 5.
  const GRID_UNIT_100 = 256;
  const GRID_PERCENT_MIN = 5;
  const GRID_PERCENT_MAX = 200;
  const GRID_PERCENT_STEP = 5;
  const GRID_PERCENT_DEFAULT = 100;
  const GRID_SIZE_MIN = GRID_UNIT_100 * GRID_PERCENT_MIN / 100;
  const GRID_SIZE_MAX = GRID_UNIT_100 * GRID_PERCENT_MAX / 100;
  const GRID_SIZE_DEFAULT = GRID_UNIT_100;

  function clampGridPercent(percent)
  {
    const n = Math.round(Number(percent) / GRID_PERCENT_STEP) * GRID_PERCENT_STEP;
    if (!Number.isFinite(n))
    {
      return GRID_PERCENT_DEFAULT;
    }
    return Math.min(GRID_PERCENT_MAX, Math.max(GRID_PERCENT_MIN, n));
  }

  function gridSizeFromPercent(percent)
  {
    return GRID_UNIT_100 * clampGridPercent(percent) / 100;
  }

  function clampGridSize(size)
  {
    const n = Number(size);
    if (!Number.isFinite(n) || n <= 0)
    {
      return GRID_SIZE_DEFAULT;
    }
    return Math.min(GRID_SIZE_MAX, Math.max(GRID_SIZE_MIN, n));
  }

  // Positive modulo so pan phase stays in [0, cell).
  function screenGridPhase(pan, cell)
  {
    const c = clampGridSize(cell);
    if (!Number.isFinite(pan))
    {
      return 0;
    }
    let phase = pan % c;
    if (phase < 0)
    {
      phase += c;
    }
    return phase;
  }

  // World-space step for drawing: skip 2^n minor lines when zoomed out so
  // on-screen spacing stays >= minScreenPx, while lines still hit the lattice.
  function gridRenderStep(cell, scale, minScreenPx)
  {
    const c = clampGridSize(cell);
    const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
    const minPx = minScreenPx == null ? 8 : minScreenPx;
    let step = c;
    while (step * s < minPx)
    {
      step *= 2;
    }
    return step;
  }

  function formatZoomPercent(scale)
  {
    const clamped = clampScale(scale);
    return Math.max(1, Math.round(clamped * 100)) + '%';
  }

  function distToSegment(px, py, ax, ay, bx, by)
  {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    if (len2 === 0)
    {
      return Math.hypot(px - ax, py - ay);
    }
    let t = ((px - ax) * dx + (py - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  function strokeHits(stroke, x, y, radius)
  {
    const points = stroke.points || [];
    const reach = radius + (stroke.width || 0) / 2;
    if (points.length === 1)
    {
      return Math.hypot(points[0].x - x, points[0].y - y) <= reach;
    }
    for (let i = 1; i < points.length; i++)
    {
      const a = points[i - 1];
      const b = points[i];
      if (distToSegment(x, y, a.x, a.y, b.x, b.y) <= reach)
      {
        return true;
      }
    }
    return false;
  }

  function pointSegDist(point, a, b)
  {
    return distToSegment(point.x, point.y, a.x, a.y, b.x, b.y);
  }

  function simplifyRdp(points, epsilon)
  {
    if (!Array.isArray(points) || points.length <= 2)
    {
      return Array.isArray(points) ? points.slice() : [];
    }
    let maxDist = 0;
    let index = 0;
    const end = points.length - 1;
    for (let i = 1; i < end; i++)
    {
      const dist = pointSegDist(points[i], points[0], points[end]);
      if (dist > maxDist)
      {
        index = i;
        maxDist = dist;
      }
    }
    if (maxDist > epsilon)
    {
      const left = simplifyRdp(points.slice(0, index + 1), epsilon);
      const right = simplifyRdp(points.slice(index), epsilon);
      return left.slice(0, -1).concat(right);
    }
    return [points[0], points[end]];
  }

  function subsamplePoints(points, maxPoints)
  {
    if (!Array.isArray(points) || points.length <= maxPoints)
    {
      return Array.isArray(points) ? points.slice() : [];
    }
    if (maxPoints < 2)
    {
      return points.slice(0, 1);
    }
    const out = [];
    const last = points.length - 1;
    for (let i = 0; i < maxPoints; i++)
    {
      const idx = Math.round((i * last) / (maxPoints - 1));
      out.push(points[idx]);
    }
    return out;
  }

  function simplifyForSync(points, epsilon, maxPoints)
  {
    const eps = epsilon == null ? 1.25 : epsilon;
    const cap = maxPoints == null ? 480 : maxPoints;
    const simplified = simplifyRdp(points, eps);
    return subsamplePoints(simplified, cap);
  }

  const api = {
    MIN_SCALE,
    MAX_SCALE,
    NASCENT_MS,
    NASCENT_MOVE_PX,
    clampScale,
    screenToWorld,
    worldToScreen,
    zoomAt,
    applyPinch,
    midpoint,
    distance,
    shouldCancelNascentStroke,
    strokeBounds,
    fitBounds,
    adaptiveGridSpacing,
    GRID_UNIT_100,
    GRID_PERCENT_MIN,
    GRID_PERCENT_MAX,
    GRID_PERCENT_STEP,
    GRID_PERCENT_DEFAULT,
    GRID_SIZE_MIN,
    GRID_SIZE_MAX,
    GRID_SIZE_DEFAULT,
    clampGridPercent,
    gridSizeFromPercent,
    clampGridSize,
    screenGridPhase,
    gridRenderStep,
    formatZoomPercent,
    distToSegment,
    strokeHits,
    simplifyRdp,
    subsamplePoints,
    simplifyForSync
  };

  if (typeof module !== 'undefined' && module.exports)
  {
    module.exports = api;
  }
  root.MelGeometry = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
