(function (root)
{
  const MIN_SCALE = 0.25;
  const MAX_SCALE = 6;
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
    distToSegment,
    strokeHits
  };

  if (typeof module !== 'undefined' && module.exports)
  {
    module.exports = api;
  }
  root.MelGeometry = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
