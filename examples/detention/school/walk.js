globalThis.Walk = (() => {
  "use strict";

  const radius = 17;
  const cell = 160;
  const stepLimit = 12;
  const epsilon = 1e-7;
  const skin = 1e-5;
  const diagonal = Math.SQRT1_2;
  const bevel = radius * (2 - Math.SQRT2);
  const axes = [
    [0, -1],
    [diagonal, -diagonal],
    [1, 0],
    [diagonal, diagonal],
    [0, 1],
    [-diagonal, diagonal],
    [-1, 0],
    [-diagonal, -diagonal],
  ];
  const cols = Math.ceil(Campus.w / cell);
  const rows = Math.ceil(Campus.h / cell);
  const colAt = (x) => Math.max(0, Math.min(cols - 1, Math.floor(x / cell)));
  const rowAt = (y) => Math.max(0, Math.min(rows - 1, Math.floor(y / cell)));
  const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));

  function rect({ x, y, w, h }, margin) {
    const left = x - margin,
      top = y - margin,
      right = x + w + margin,
      bottom = y + h + margin;
    return { left, top, right, bottom, col: colAt(left), row: rowAt(top) };
  }

  // A circumscribed octagon protects the 17px foot radius without square corners.
  function footprintSolid(footprint) {
    const box = rect(footprint, radius);
    const { left: l, right: r, top: t, bottom: b } = box;
    const corners = [
      [l + bevel, t],
      [r - bevel, t],
      [r, t + bevel],
      [r, b - bevel],
      [r - bevel, b],
      [l + bevel, b],
      [l, b - bevel],
      [l, t + bevel],
    ];
    const limits = corners.map(([x, y], i) => x * axes[i][0] + y * axes[i][1] - epsilon);
    return { ...box, corners, limits };
  }

  const solids = [...Campus.walls, ...Campus.props].map(footprintSolid);

  function index(boxes) {
    const bins = Array.from({ length: cols * rows }, () => []);
    for (const box of boxes) {
      const lastRow = rowAt(box.bottom),
        lastCol = colAt(box.right);
      for (let row = box.row; row <= lastRow; row++) {
        for (let col = box.col; col <= lastCol; col++) bins[row * cols + col].push(box);
      }
    }
    return bins;
  }

  const walls = index(Campus.walls.map((wall) => rect(wall, 0)));

  function contains(solid, x, y) {
    if (x <= solid.left || x >= solid.right || y <= solid.top || y >= solid.bottom) return false;
    for (let face = 0; face < axes.length; face++) {
      const [nx, ny] = axes[face];
      if (x * nx + y * ny >= solid.limits[face]) return false;
    }
    return true;
  }

  function clear(matter, x, y) {
    if (!(x >= radius && x <= Campus.w - radius && y >= radius && y <= Campus.h - radius))
      return false;
    for (const solid of matter[rowAt(y) * cols + colAt(x)])
      if (contains(solid, x, y)) return false;
    return true;
  }

  function scan(bins, test, x, y, dx, dy, hit) {
    const left = Math.min(x, x + dx),
      right = Math.max(x, x + dx);
    const top = Math.min(y, y + dy),
      bottom = Math.max(y, y + dy);
    const firstRow = rowAt(top),
      lastRow = rowAt(bottom);
    const firstCol = colAt(left),
      lastCol = colAt(right);
    for (let row = firstRow; row <= lastRow; row++) {
      for (let col = firstCol; col <= lastCol; col++) {
        for (const box of bins[row * cols + col]) {
          // Only examine a box in the first cell it shares with this sweep.
          if (
            row !== Math.max(firstRow, box.row) ||
            col !== Math.max(firstCol, box.col) ||
            right < box.left ||
            left > box.right ||
            bottom < box.top ||
            top > box.bottom
          )
            continue;
          if (test(box, x, y, dx, dy, hit) && !hit) return true;
        }
      }
    }
    return false;
  }

  // Clip an entire segment against the open collision interior, not just its end.
  function clipsSolid(solid, x, y, dx, dy, hit) {
    let enter = 0,
      exit = hit ? hit.t : 1,
      face = -1;
    for (let i = 0; i < axes.length; i++) {
      const [nx, ny] = axes[i];
      const gap = solid.limits[i] - (x * nx + y * ny);
      const rate = dx * nx + dy * ny;
      if (rate < 0) {
        const t = gap / rate;
        if (t >= enter) {
          enter = t;
          face = i;
        }
      } else if (rate > 0) {
        exit = Math.min(exit, gap / rate);
      } else if (gap <= 0) return false;
      if (enter >= exit) return false;
    }
    if (hit) {
      hit.t = enter;
      if (face >= 0) [hit.nx, hit.ny] = axes[face];
      else {
        hit.nx = 0;
        hit.ny = 0;
      }
    }
    return true;
  }

  function clipsWall({ left, right, top, bottom }, x, y, dx, dy) {
    let enter = 0,
      exit = 1;
    if (dx) {
      const a = (left - x) / dx,
        b = (right - x) / dx;
      enter = Math.max(enter, Math.min(a, b));
      exit = Math.min(exit, Math.max(a, b));
    } else if (x < left || x > right) return false;
    if (dy) {
      const a = (top - y) / dy,
        b = (bottom - y) / dy;
      enter = Math.max(enter, Math.min(a, b));
      exit = Math.min(exit, Math.max(a, b));
    } else if (y < top || y > bottom) return false;
    return enter <= exit;
  }

  function sight(obstruction, a, b, range, lookingAtCart) {
    const dx = b.x - a.x,
      dy = b.y - a.y;
    if (!(dx * dx + dy * dy <= range * range) || scan(walls, clipsWall, a.x, a.y, dx, dy, null))
      return false;
    if (!obstruction) return true;
    if (lookingAtCart && b.x >= obstruction.left && b.x <= obstruction.right &&
      b.y >= obstruction.top && b.y <= obstruction.bottom) return true;
    return !clipsWall(obstruction, a.x, a.y, dx, dy);
  }

  function straight(matter, a, b) {
    return !scan(matter, clipsSolid, a.x, a.y, b.x - a.x, b.y - a.y, null);
  }

  function sweep(matter, impact, x, y, dx, dy) {
    impact.t = 1;
    impact.nx = impact.ny = 0;
    scan(matter, clipsSolid, x, y, dx, dy, impact);
  }

  function slide(matter, impact, actor, dx, dy, length) {
    let traveled = 0;
    // Advance to contact, then sweep the unspent movement along its tangent.
    for (let contact = 0; contact < 2 && length > epsilon; contact++) {
      sweep(matter, impact, actor.x, actor.y, dx, dy);
      const fraction = impact.t === 1 ? 1 : Math.max(0, impact.t - skin / length);
      actor.x += dx * fraction;
      actor.y += dy * fraction;
      traveled += length * fraction;
      if (impact.t === 1) break;
      const into = dx * impact.nx + dy * impact.ny;
      dx = (dx - into * impact.nx) * (1 - fraction);
      dy = (dy - into * impact.ny) * (1 - fraction);
      length = Math.hypot(dx, dy);
    }
    return traveled;
  }

  function animate(actor, traveled, dx, dy) {
    actor.walking = traveled > epsilon;
    if (!actor.walking) return;
    actor.walk = (actor.walk ?? 0) + traveled;
    // Nearest of the eight compass directions. A blocked or idle foot keeps its facing.
    const ax = Math.abs(dx),
      ay = Math.abs(dy);
    const sector = Math.SQRT2 - 1;
    actor.dx = ax >= ay * sector ? Math.sign(dx) : 0;
    actor.dy = ay >= ax * sector ? Math.sign(dy) : 0;
  }

  function move(matter, impact, actor, dx, dy, distance) {
    const length = Math.hypot(dx, dy);
    const x = actor.x,
      y = actor.y;
    let traveled = 0;
    if (length > 0 && distance > 0) {
      const steps = Math.ceil(distance / stepLimit);
      const stride = distance / steps;
      dx = (dx / length) * stride;
      dy = (dy / length) * stride;
      for (let i = 0; i < steps; i++) {
        const advanced = slide(matter, impact, actor, dx, dy, stride);
        traveled += advanced;
        if (advanced <= epsilon) break;
      }
    }
    animate(actor, traveled, actor.x - x, actor.y - y);
  }

  function follow(matter, impact, actor, route, distance) {
    let traveled = 0,
      lastX = 0,
      lastY = 0;
    while (route.length) {
      const target = route[0];
      const dx = target.x - actor.x,
        dy = target.y - actor.y;
      const length = Math.hypot(dx, dy);
      if (length <= epsilon) {
        route.shift();
        continue;
      }
      if (!(distance > epsilon)) break;
      const stride = Math.min(distance, length);
      const fraction = stride / length;
      sweep(matter, impact, actor.x, actor.y, dx * fraction, dy * fraction);
      const advance = impact.t === 1 ? stride : Math.max(0, stride * impact.t - skin);
      if (advance > epsilon) {
        const done = advance === length;
        lastX = dx;
        lastY = dy;
        actor.x = done ? target.x : actor.x + dx * (advance / length);
        actor.y = done ? target.y : actor.y + dy * (advance / length);
        traveled += advance;
        distance -= advance;
        if (done) {
          route.shift();
          continue;
        }
      }
      break;
    }
    animate(actor, traveled, lastX, lastY);
  }

  function routeMap(solids, matter) {
    const edges = solids.flatMap(({ corners }, owner) =>
      corners.map(([x, y], i) => {
        const [endX, endY] = corners[(i + 1) % corners.length];
        const dx = endX - x,
          dy = endY - y;
        return { owner, x, y, dx, dy, length2: dx * dx + dy * dy };
      }),
    );
    const vertices = edges.filter(({ x, y }) => clear(matter, x, y)).map(({ x, y }) => ({ x, y }));
    const floorCorners = [...vertices];

    // Where footprints overlap, the closest exposed point can be an edge crossing.
    for (let i = 0; i < edges.length; i++) {
      const a = edges[i];
      for (let j = i + 1; j < edges.length; j++) {
        const b = edges[j];
        if (a.owner === b.owner) continue;
        const cross = a.dx * b.dy - a.dy * b.dx;
        if (Math.abs(cross) < epsilon) continue;
        const dx = b.x - a.x,
          dy = b.y - a.y;
        const t = (dx * b.dy - dy * b.dx) / cross;
        const u = (dx * a.dy - dy * a.dx) / cross;
        if (t <= 0 || t >= 1 || u <= 0 || u >= 1) continue;
        const x = a.x + a.dx * t,
          y = a.y + a.dy * t;
        if (clear(matter, x, y)) floorCorners.push({ x, y });
      }
    }

    function floorGoal(x, y) {
      let best = Infinity,
        goalX,
        goalY;
      for (const p of floorCorners) {
        const dx = p.x - x,
          dy = p.y - y;
        const score = dx * dx + dy * dy;
        if (score < best) {
          best = score;
          goalX = p.x;
          goalY = p.y;
        }
      }
      for (const edge of edges) {
        const t = ((x - edge.x) * edge.dx + (y - edge.y) * edge.dy) / edge.length2;
        if (t <= 0 || t >= 1) continue;
        const px = edge.x + t * edge.dx,
          py = edge.y + t * edge.dy;
        const dx = px - x,
          dy = py - y;
        const score = dx * dx + dy * dy;
        if (score < best && clear(matter, px, py)) {
          best = score;
          goalX = px;
          goalY = py;
        }
      }
      return { x: goalX, y: goalY };
    }

    // Only convex footprint corners are needed for shortest bends. Build their
    // mutual visibility once; each request adds just its start and goal to A*.
    const links = vertices.map(() => []);
    for (let i = 0; i < vertices.length; i++) {
      const a = vertices[i];
      for (let j = i + 1; j < vertices.length; j++) {
        const b = vertices[j];
        if (!straight(matter, a, b)) continue;
        const length = Math.hypot(b.x - a.x, b.y - a.y);
        if (length <= epsilon) continue;
        links[i].push({ target: j, length });
        links[j].push({ target: i, length });
      }
    }

    function detour(from, goal) {
      const count = vertices.length;
      const cost = new Float64Array(count).fill(Infinity);
      const estimates = new Float64Array(count);
      const previous = new Int32Array(count).fill(-1);
      const closed = new Uint8Array(count);
      for (let i = 0; i < count; i++) {
        const here = vertices[i];
        estimates[i] = Math.hypot(goal.x - here.x, goal.y - here.y);
        if (straight(matter, from, here)) cost[i] = Math.hypot(here.x - from.x, here.y - from.y);
      }
      for (;;) {
        let current = -1,
          best = Infinity;
        for (let i = 0; i < count; i++) {
          const estimate = cost[i] + estimates[i];
          if (!closed[i] && estimate < best) {
            current = i;
            best = estimate;
          }
        }
        if (current < 0) return [];
        if (straight(matter, vertices[current], goal)) {
          const route = [goal];
          for (let i = current; i !== -1; i = previous[i]) {
            const { x, y } = vertices[i];
            if (Math.hypot(x - from.x, y - from.y) > epsilon) route.push({ x, y });
          }
          route.reverse();
          return route;
        }
        closed[current] = 1;
        for (const { target, length } of links[current]) {
          const next = cost[current] + length;
          if (!closed[target] && next < cost[target]) {
            cost[target] = next;
            previous[target] = current;
          }
        }
      }
    }

    return { floorGoal, detour };
  }

  function terrain(solids, obstruction = null) {
    const matter = index(solids);
    let map;
    const graph = () => (map ??= routeMap(solids, matter));

    function path(from, to) {
      if (!clear(matter, from.x, from.y) || !Number.isFinite(to.x) || !Number.isFinite(to.y)) return [];
      const x = clamp(to.x, radius, Campus.w - radius);
      const y = clamp(to.y, radius, Campus.h - radius);
      const goal = clear(matter, x, y) ? { x, y } : graph().floorGoal(to.x, to.y);
      if (Math.hypot(goal.x - from.x, goal.y - from.y) <= epsilon) return [];
      return straight(matter, from, goal) ? [goal] : graph().detour(from, goal);
    }

    return { matter, path, obstruction };
  }

  function walker(currentTerrain) {
    const impact = { t: 1, nx: 0, ny: 0 };
    return {
      clear: (x, y) => clear(currentTerrain().matter, x, y),
      move: (actor, dx, dy, distance) => move(currentTerrain().matter, impact, actor, dx, dy, distance),
      path: (from, to) => currentTerrain().path(from, to),
      follow: (actor, route, distance) => follow(currentTerrain().matter, impact, actor, route, distance),
      sight: (a, b, range = Infinity, lookingAtCart = false) =>
        sight(currentTerrain().obstruction, a, b, range, lookingAtCart),
    };
  }

  const base = terrain(solids);
  const books = Campus.stations.find(({ kind }) => kind === "books");

  function open() {
    const { bay, footprint } = globalThis.Workshop?.card({ station: books }) ?? {};
    const parkedSolids = bay ? [...solids, footprintSolid(bay)] : solids;
    const parked = bay ? terrain(parkedSolids) : base;
    const aisle = footprint && footprintSolid(footprint);
    let active, current = parked;

    function cart(blocked, actors) {
      if (!blocked) {
        current = parked;
        return true;
      }
      if (current === active) return true;
      if (!aisle || actors.some((actor) => actor && contains(aisle, actor.x, actor.y))) return false;
      active ??= terrain([...parkedSolids, aisle], rect(footprint, 0));
      current = active;
      return true;
    }

    return Object.freeze({ ...walker(() => current), cart });
  }

  return Object.freeze({ ...walker(() => base), open });
})();
