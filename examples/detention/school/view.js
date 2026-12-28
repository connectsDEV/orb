globalThis.SchoolView = (() => {
  "use strict";
  const canvas = document.getElementById("world");
  const ctx = canvas.getContext("2d", { alpha: false });
  const { w, h, props, walls, doors, stations, spawn, seats } = Campus;
  const field = Campus.roomAt;
  const { symbol } = paintStation;
  const colors = {
    ink: "#172637",
    paper: "#fffbec",
    gold: "#ffcf45",
    ready: "#9fe6bd",
    damage: "#ff806c",
  };
  const lobbyActors = spawn.slice(1).map(({ x, y }, i) => ({
    id: i + 1,
    x,
    y,
    dx: 0,
    dy: 1,
    walk: 0,
    walking: false,
    mood: i === 3 ? "happy" : "idle",
  }));
  const lightRadius = 155; // The same world-unit limit as the round's lights-out sight.
  const camera = { x: w / 2, y: h / 2, z: 1 };
  let width = 0,
    height = 0,
    dpr = 1,
    floor,
    objects,
    drawn = false,
    drawnScene,
    drawnSystem,
    forceCamera = true;
  const portraitCache = new Map();
  const labels = [];
  const hud = document.querySelectorAll(
    "#score, #location, #top nav, #objective, #emergency, #distraction, #actions, #station-condition, #control-pad, .tools, #key-hint, #live-message",
  );
  let hudChanged = true;
  const exclusions = [];
  function measureHud() {
    exclusions.length = 0;
    for (const element of hud) {
      const { x, y, width: w, height: h } = element.getBoundingClientRect();
      if (w && h) exclusions.push({ x: x + w / 2, y: y + h / 2, hw: w / 2, hh: h / 2 });
    }
    hudChanged = false;
  }
  function surface(width, height, scale = 1) {
    const c = document.createElement("canvas");
    c.width = Math.ceil(width * scale);
    c.height = Math.ceil(height * scale);
    const buffer = c.getContext("2d");
    buffer.scale(scale, scale);
    return buffer;
  }
  function portrait(id, mood = "idle") {
    const k = id + ":" + mood;
    if (!portraitCache.has(k)) {
      const g = surface(100, 100);
      g.fillStyle = seats[id].color;
      g.beginPath();
      g.arc(50, 50, 46, 0, Math.PI * 2);
      g.save();
      g.clip();
      g.fill();
      g.fillStyle = "#fff8dc58";
      for (let y = 18; y < 100; y += 12) g.fillRect(0, y, 100, 1);
      Cast.face(g, id, 50, 52, 93, mood);
      g.restore();
      g.beginPath();
      g.arc(50, 50, 46, 0, Math.PI * 2);
      g.lineWidth = 5;
      g.strokeStyle = colors.ink;
      g.stroke();
      portraitCache.set(k, g.canvas);
    }
    return portraitCache.get(k);
  }
  function resize() {
    const scale = Math.min(2, window.devicePixelRatio || 1);
    if (width === canvas.clientWidth && height === canvas.clientHeight && dpr === scale) return;
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    dpr = scale;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    labels.length = 0;
    hudChanged = true;
    forceCamera = true;
    drawn = false;
  }
  function prepare() {
    resize();
    // Cache the stationary scenery separately so feet can cross behind props.
    const scale = Math.min(1.65, Math.max(1.25, dpr));
    const base = surface(w + 100, h + 180, scale);
    base.translate(50, 126);
    Scenery.floor(base);
    floor = base.canvas;
    objects = [...props, ...walls]
      .map((p) => {
        const x = p.x - 42,
          y = p.y - 140,
          bw = p.w + 84,
          bh = p.h + 192;
        const g = surface(bw, bh, scale);
        g.translate(-x, -y);
        Scenery.object(g, p);
        return { x, y, w: bw, h: bh, depth: p.y + p.h, image: g.canvas, p };
      })
      .sort((a, b) => a.depth - b.depth);
    new ResizeObserver(resize).observe(canvas);
    const panels = new ResizeObserver(() => { hudChanged = true; });
    for (const element of hud) panels.observe(element);
    document.getElementById("portrait").getContext("2d").drawImage(portrait(Campus.you), 0, 0);
  }
  function locate(clientX, clientY) {
    const b = canvas.getBoundingClientRect();
    return {
      x: (clientX - b.left - width / 2) / camera.z + camera.x,
      y: (clientY - b.top - height / 2) / camera.z + camera.y,
    };
  }
  const library = Workshop.card({ station: stations.find((s) => s.kind === "books") });
  const cartStroke = 3;
  function cartParts(r) {
    const books = [];
    for (let x = 5; x < r.w - 9; x += 12)
      books.push({ x, y: -7, w: 10, h: r.h - 12 });
    const wheels = [10, r.w - 10].map((x) => ({ x, y: r.h - 6, radius: 7 }));
    return { ...r, books, wheels };
  }
  const bay = cartParts(library.bay);
  const aisle = cartParts(library.footprint);
  function cartHit(p, r, parked) {
    const x = p.x - r.x, y = p.y - r.y;
    const pad = cartStroke / 2;
    if (x >= -pad && x <= r.w + pad && y >= -pad && y <= r.h + pad) return true;
    if (!parked) return false;
    return r.books.some((book) => x >= book.x - pad && x <= book.x + book.w + pad &&
      y >= book.y - pad && y <= book.y + book.h + pad) ||
      r.wheels.some((wheel) => Math.hypot(x - wheel.x, y - wheel.y) <= wheel.radius);
  }
  function pointedStation(p, cart) {
    const x = screenX(p.x);
    const y = screenY(p.y);
    const tag = labels.find(
      (box) => box.station && Math.abs(x - box.x) <= box.hw && Math.abs(y - box.y) <= box.hh,
    );
    if (tag) return stations.find((s) => s.id === tag.station.id);
    // The bay is permanent scenery, even beyond sight of the cart itself.
    if (cartHit(p, bay, cart === "bay") || (cart === "aisle" && cartHit(p, aisle, true))) return null;
    return stations.find(
      (s) =>
        Math.abs(s.x - p.x) < Math.max(45, 51 / camera.z) && p.y >= s.y - 159 && p.y <= s.y + 26,
    );
  }
  function frame(player, lobby, dt, motion) {
    const narrow = width <= 760 && height > width;
    const z = lobby
      ? narrow
        ? Math.min(width / 695, height / 1110)
        : Math.min(width / 1200, height / 716)
      : Math.max(
          width / 1470,
          height / 1240,
          Math.min(width / (narrow ? 533 : 990), height / 495, 1.75),
        );
    camera.z = z;
    const centerX = lobby ? 887 - (narrow ? 0 : Math.max(155, (width * 0.2) / z)) : player.x;
    // Leave room above a northern station for its use marker and the
    // player's name; the touch HUD otherwise covers both at the map edge.
    const centerY = lobby ? 605 + (narrow ? (height * 0.29) / z : 0) : player.y - 52;
    const bounded = (value, span, extent) =>
      Math.min(extent - span / 2 + 47, Math.max(span / 2 - 47, value));
    const x = lobby ? centerX : bounded(centerX, width / z, w),
      y = lobby
        ? centerY
        : Math.min(
            h - height / (2 * z) + 47,
            Math.max(height / (2 * z) - (narrow ? 150 : 56), centerY),
          );
    const k = !motion || forceCamera || lobby ? 1 : 1 - Math.exp(-12 * dt);
    camera.x += (x - camera.x) * k;
    camera.y += (y - camera.y) * k;
    forceCamera = false;
  }
  const bound = (value, low, high) => Math.min(Math.max(value, low), high);
  const screenX = (x) => (x - camera.x) * camera.z + width / 2;
  const screenY = (y) => (y - camera.y) * camera.z + height / 2;
  const stationPaper = (s) => (s.ready ? colors.ready : s.damaged ? colors.damage : colors.paper);
  // Place the printed labels in screen pixels, independent of the camera zoom.
  // Plain leaders identify moved labels without changing any pupil's feet or sight.
  function ticket(label, anchorX, anchorY, top, fill, { glyph, pupil }, station, selected) {
    const size = width <= 760 ? 14 : 16;
    const font = `700 ${size}px Atkinson, system-ui, sans-serif`;
    ctx.font = font;
    const stampWidth = size + 9;
    const hw = Math.min((ctx.measureText(label).width + stampWidth + 18) / 2, width / 2 - 5);
    const hh = size / 2 + 6;
    const originX = bound(anchorX, hw + 4, width - hw - 4);
    const originY = bound(top, hh + 4, height - hh - 4);
    let x, y, best = Infinity;
    // The nearest open slot on a row is either at the anchor or flush with
    // an obstacle. Check both sides, including the edges between rows.
    const fit = (row) => {
      if (row < hh + 4 || row > height - hh - 4 || (row - originY) ** 2 >= best) return;
      for (let side = -1; side <= 1; side += 2) {
        let col = originX;
        while (col >= hw + 4 && col <= width - hw - 4) {
          const score = (col - originX) ** 2 + (row - originY) ** 2;
          if (score >= best) break;
          const obstacle = labels.find((box) =>
            Math.abs(box.y - row) < box.hh + hh + 3.9 && Math.abs(box.x - col) < box.hw + hw + 3.9);
          if (!obstacle) {
            x = col;
            y = row;
            best = score;
            break;
          }
          col = obstacle.x + side * (obstacle.hw + hw + 4);
        }
        if (!best) break;
      }
    };
    fit(originY);
    if (best) {
      for (const box of labels) {
        fit(box.y - box.hh - hh - 4);
        fit(box.y + box.hh + hh + 4);
      }
    }
    if (best === Infinity) return;
    labels.push({ x, y, hw, hh, station, label, glyph, pupil, stampWidth, size, font, fill, selected });
    // Start at the edge of this pupil's head, not the top of the row behind
    // them. Don't run a long station leader through a crowd of witnesses.
    const distance = Math.hypot(x - anchorX, y - anchorY);
    if (station && distance > 56) return;
    const inset = station ? 0 : Math.min(1, (22 * camera.z) / distance);
    ctx.beginPath();
    ctx.moveTo(anchorX + (x - anchorX) * inset, anchorY + (y - anchorY) * inset);
    ctx.lineTo(x, y);
    ctx.strokeStyle = colors.paper;
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
  function printTicket({ x, y, hw, hh, station, label, glyph, pupil, stampWidth, size, font, fill, selected }) {
    const radius = station ? 4 : 9;
    ctx.strokeStyle = colors.ink;
    ctx.beginPath();
    ctx.roundRect(x - hw, y - hh + 2, 2 * hw, 2 * hh, radius);
    ctx.fillStyle = colors.ink;
    ctx.fill();
    ctx.beginPath();
    ctx.roundRect(x - hw, y - hh, 2 * hw, 2 * hh, radius);
    ctx.fillStyle = fill;
    ctx.lineWidth = selected ? 3 : 1.5;
    ctx.fill();
    ctx.stroke();

    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    ctx.fillStyle = colors.ink;
    if (pupil) {
      ctx.drawImage(portrait(pupil), x - hw + 3, y - hh + 1, 2 * hh - 2, 2 * hh - 2);
    } else {
      ctx.fillRect(x - hw + 4, y - hh + 2, size + 2, 2 * hh - 8);
      ctx.fillStyle = colors.paper;
      ctx.font = `700 ${size}px system-ui, sans-serif`;
      ctx.fillText(glyph, x - hw + 5 + size / 2, y - 1);
    }
    ctx.fillStyle = colors.ink;
    ctx.font = font;
    ctx.fillText(label, x + stampWidth / 2, y - 1, 2 * hw - stampWidth - 14);
  }
  const activity = { working: " · Working", watching: " · Watching", thinking: " · Thinking" };
  function pupilTicket(a, human) {
    const x = screenX(a.x);
    const y = screenY(a.y - 61);
    if (x < 0 || x > width || y + 45 * camera.z < 0 || y - 40 * camera.z > height) return;
    ticket(
      seats[a.id].name + (activity[a.mood] || ""),
      x,
      y,
      screenY(a.y - 104) - 19,
      human ? colors.gold : colors.paper,
      human ? { glyph: "★" } : { pupil: a.id },
      null,
      human,
    );
  }
  function marker(s, selected, nearby, cooldown, effect) {
    const x = screenX(s.x);
    const y = screenY(s.y - 137);
    if (x < 0 || x > width || y < -72 * camera.z || y > height) return;
    const status = s.ready
      ? " · ✓ Ready"
      : s.damaged
        ? " · ! Repair"
        : s.kind === "bell" && cooldown > 0
          ? " · Waiting"
          : "";
    ticket(
      effect ? `! ${effect.label}` : s.label + status,
      x,
      y + 12,
      y - 6,
      effect ? colors.damage : selected ? colors.gold : stationPaper(s),
      { glyph: symbol(s) },
      s,
      nearby || selected,
    );
  }
  function outline(x, y, rx, ry, color, weight) {
    ctx.strokeStyle = color;
    ctx.lineWidth = weight;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  function waypoints(player, route, time, lightsOut) {
    if (!route.length) return;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(player.x, player.y);
    for (const p of route) ctx.lineTo(p.x, p.y);
    ctx.lineCap = "round";
    ctx.setLineDash([2, 18]);
    ctx.lineDashOffset = -time * 34;
    ctx.lineWidth = 8;
    ctx.strokeStyle = lightsOut ? colors.ink : "#153750b3";
    ctx.stroke();
    ctx.lineWidth = 4;
    ctx.strokeStyle = lightsOut ? "#fff0ad" : colors.paper;
    ctx.stroke();
    ctx.restore();
    const p = route.at(-1);
    outline(p.x, p.y, 17, 9, colors.ink, 6);
    outline(p.x, p.y, 17, 9, colors.gold, 3);
  }
  function dimOtherRooms(me) {
    const current = field(me.x, me.y);
    ctx.fillStyle = "#15223e5d";
    for (const room of Campus.rooms) {
      if (room === current) continue;
      const margin = 3;
      ctx.fillRect(room.x - margin, room.y - margin, room.w + margin * 2, room.h + margin * 2);
    }
  }
  function dusk(me, l, t, r, b) {
    const shade = ctx.createRadialGradient(me.x, me.y, 0, me.x, me.y, lightRadius);
    shade.addColorStop(0, "#19243d14");
    shade.addColorStop(0.76, "#19243d14");
    shade.addColorStop(1, "#19243d70");
    ctx.fillStyle = shade;
    ctx.fillRect(l, t, r - l, b - t);
  }
  function nightGuides() {
    const hall = Campus.rooms.at(-1);
    const mid = hall.y + hall.h / 2;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    for (const y of [mid - 44, mid + 44]) {
      ctx.moveTo(hall.x + 3, y);
      ctx.lineTo(hall.x + hall.w - 3, y);
    }
    for (const { x, y, dir, width } of doors) {
      for (const side of [-1, 1]) {
        const jamb = x + side * (width / 2 - 12);
        ctx.moveTo(jamb, y - 15);
        ctx.lineTo(jamb, y + 15);
      }
      for (const k of [-12, 0]) {
        ctx.moveTo(x - 13, y + dir * k);
        ctx.lineTo(x, y + dir * (10 + k));
        ctx.lineTo(x + 13, y + dir * k);
      }
    }
    ctx.lineWidth = 8;
    ctx.strokeStyle = colors.ink;
    ctx.stroke();
    ctx.lineWidth = 4;
    ctx.strokeStyle = "#fff0ad";
    ctx.stroke();
    ctx.restore();
  }
  // Printed trim, not a flashing beacon. Keep it outside the floor and HUD layout.
  function alarmTrim() {
    const band = 6;
    ctx.fillStyle = "#ffbf52";
    ctx.fillRect(0, 0, width, band);
    ctx.fillRect(0, height - band, width, band);
    ctx.fillStyle = "#922f2a";
    ctx.beginPath();
    for (const y of [0, height - band]) {
      for (let x = -band; x < width; x += 20) {
        ctx.moveTo(x, y + band);
        ctx.lineTo(x + band, y);
        ctx.lineTo(x + 2 * band, y);
        ctx.lineTo(x + band, y + band);
        ctx.closePath();
      }
    }
    ctx.fill();
  }
  function cue(s, me, scale) {
    const sx = (s.x - camera.x) * scale + width / 2,
      sy = (s.y - camera.y) * scale + height / 2;
    if (sx > 40 && sy > 120 && sx < width - 40 && sy < height - 110) return;
    const angle = Math.atan2(s.y - me.y, s.x - me.x),
      rx = Math.min(width * 0.36, 295),
      ry = Math.min(height * 0.26, 218);
    ctx.save();
    ctx.translate(width / 2 + rx * Math.cos(angle), height / 2 + ry * Math.sin(angle));
    ctx.rotate(angle);
    ctx.lineWidth = 3;
    ctx.strokeStyle = colors.ink;
    ctx.fillStyle = colors.gold;
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(16, 0);
    ctx.lineTo(-11, -13);
    ctx.lineTo(-5, 0);
    ctx.lineTo(-11, 13);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
  // Separate overlapping silhouettes at busy tables. The room, interaction
  // distances, path and private sight tests always use the original feet.
  const offsets = [
    [0, 0],
    [-70, 0],
    [70, 0],
    [0, 70],
    [-70, 70],
    [70, 70],
    [0, -70],
    [-70, -70],
    [70, -70],
    [-140, 0],
    [140, 0],
  ];
  function spreadPupils(actors, me, lightsOut) {
    const group = [me];
    for (const a of actors) {
      if (a === me) continue;
      const room = field(a.x, a.y);
      let placed = a;
      for (const [dx, dy] of offsets) {
        const x = a.x + dx,
          y = a.y + dy;
        if (group.some((p) => Math.abs(p.x - x) < 60 && Math.abs(p.y - y) < 61)) continue;
        if (dx || dy) {
          if (field(x, y) !== room || !Walk.clear(x, y) || !Walk.sight(a, { x, y })) continue;
          if (lightsOut && (Math.hypot(x - me.x, y - me.y) > lightRadius || !Walk.sight(me, { x, y })))
            continue;
          placed = { ...a, x, y };
        }
        break;
      }
      group.push(placed);
    }
    return group;
  }
  function drawCart(view, me) {
    if (field(me.x, me.y).id !== "library") return;
    const blocked = view.cart === "aisle";
    ctx.save();
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = cartStroke;
    ctx.fillStyle = "#dbb681";
    ctx.fillRect(bay.x, bay.y, bay.w, bay.h);
    ctx.strokeRect(bay.x, bay.y, bay.w, bay.h);
    ctx.fillStyle = "#59443d";
    for (const x of [bay.x + 5, bay.x + bay.w - 14])
      ctx.fillRect(x, bay.y + 3, 9, bay.h - 6);
    ctx.font = "bold 16px Atkinson, sans-serif";
    ctx.textAlign = "center";
    ctx.fillStyle = colors.ink;
    ctx.fillText("BAY", bay.x + bay.w / 2, bay.y - 6);
    if (view.cart) {
      const p = blocked ? aisle : bay;
      ctx.translate(p.x, p.y);
      ctx.fillStyle = "#997047";
      ctx.fillRect(0, 0, p.w, p.h - 8);
      ctx.strokeRect(0, 0, p.w, p.h - 8);
      const spines = [colors.damage, colors.gold, colors.ready];
      let index = 0;
      for (const { x, y, w, h } of p.books) {
        ctx.fillStyle = spines[index++ % spines.length];
        ctx.fillRect(x, y, w, h);
        ctx.strokeRect(x, y, w, h);
      }
      ctx.fillStyle = colors.ink;
      for (const { x, y, radius } of p.wheels) {
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }
  function render(view, selected, time, dt, motion, paused) {
    if (!floor || !width || !height) return;
    const lobby = !view;
    const active = view?.phase === "roam" || view?.phase === "job";
    const scene = lobby ? "lobby" : active ? "campus" : "closed";
    const system = active ? view.emergency?.system : undefined;
    if ((paused || (lobby && !motion)) && drawn && scene === drawnScene && system === drawnSystem)
      return;
    const animate = motion && !paused && scene !== "closed";
    const lightsOut = system === "lights";
    const actors = lobby ? lobbyActors : view.actors;
    const me = actors.find((a) => a.id === Campus.you);
    if (!paused || !drawn) frame(me, lobby, dt, animate);
    const { x, y, z } = camera,
      l = x - width / (2 * z),
      t = y - height / (2 * z),
      r = l + width / z,
      b = t + height / z;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#153e43";
    ctx.fillRect(0, 0, width, height);
    ctx.save();
    ctx.scale(z, z);
    ctx.translate(-l, -t);
    ctx.drawImage(floor, -50, -126, w + 100, h + 180);
    if (animate && !lightsOut) Scenery.life(ctx, time);
    if (lightsOut) nightGuides();
    if (active) {
      for (const s of view.stations)
        if (s.id === selected || s.id === view.nearby) {
          outline(s.x, s.y, 38, 19, colors.ink, 7);
          outline(s.x, s.y, 38, 19, s.damaged ? colors.damage : colors.gold, 4);
        }
      waypoints(me, view.route, animate && !lightsOut ? time : 0, lightsOut);
    }
    // The round already filters its active actor projection by real sight.
    // A paused hearing must not keep the last active frame or its labels behind it.
    const byDepth = lobby ? actors.slice() : active ? spreadPupils(actors, me, lightsOut) : [me];
    byDepth.sort((a, b) => a.y - b.y);
    let i = 0;
    function actor(a) {
      if (a.id === Campus.you && active) {
        outline(a.x, a.y, 34, 16, colors.ink, 7);
        outline(a.x, a.y, 34, 16, colors.gold, 4);
      }
      Cast.draw(ctx, a, animate ? time : 0);
    }
    for (const o of objects) {
      if (o.x + o.w < l || o.x > r || o.y + o.h < t || o.y > b) continue;
      while (i < byDepth.length && byDepth[i].y <= o.depth) actor(byDepth[i++]);
      const block =
        me.y <= o.depth && me.y > o.p.y - 65 && me.x >= o.p.x - 18 && me.x <= o.p.x + o.p.w + 18;
      if (block && !lobby) ctx.globalAlpha = 0.48;
      ctx.drawImage(o.image, o.x, o.y, o.w, o.h);
      if (block && !lobby) ctx.globalAlpha = 1;
    }
    while (i < byDepth.length) actor(byDepth[i++]);
    if (!lobby) {
      if (active) drawCart(view, me);
      dimOtherRooms(me);
      if (lightsOut) dusk(me, l, t, r, b);
    }
    ctx.restore();

    labels.length = 0;
    if (active) {
      if (system === "alarm") alarmTrim();
      if (selected) {
        const s = stations.find((v) => v.id === selected);
        if (s) cue(s, me, z);
      }
      if (hudChanged) measureHud();
      labels.push(...exclusions);
      for (const a of byDepth)
        labels.push({ x: screenX(a.x), y: screenY(a.y - 52), hw: z * 26, hh: z * 39 });
      const firstTicket = labels.length;
      pupilTicket(me, true);
      for (const a of byDepth) if (a.id !== Campus.you) pupilTicket(a, false);
      // This round can have one live disruption. Never draw a tell from
      // the public progress meter or a pupil's current position.
      const effect = view.effects[0];
      for (const s of view.stations)
        marker(s, selected === s.id, view.nearby === s.id, view.cooldown,
          effect?.station === s.id ? effect : null);
      // Leaders run underneath the print, including at a crowded desk.
      for (let i = firstTicket; i < labels.length; i++) printTicket(labels[i]);
    }
    drawn = true;
    drawnScene = scene;
    drawnSystem = system;
  }
  function minimap(host, view, selected) {
    const g = host.getContext("2d");
    const scale = host.width / w;
    g.setTransform(scale, 0, 0, scale, 0, 0);
    g.drawImage(floor, -50, -126, w + 100, h + 180);
    for (const o of objects) g.drawImage(o.image, o.x, o.y, o.w, o.h);
    g.fillStyle = "#1f253b44";
    g.fillRect(0, 0, w, h);
    g.textAlign = "center";
    g.textBaseline = "middle";
    for (const s of view.stations) {
      const focused = s.id === selected;
      const y = s.y - 35;
      g.beginPath();
      g.roundRect(s.x - 56, y - 51, 112, 102, focused ? 7 : 27);
      g.fillStyle = focused ? colors.gold : stationPaper(s);
      g.fill();
      g.lineWidth = focused ? 11 : 6;
      g.strokeStyle = colors.ink;
      g.stroke();
      if (focused) {
        g.beginPath();
        g.roundRect(s.x - 44, y - 39, 88, 78, 6);
        g.lineWidth = 4;
        g.stroke();
      }
      g.fillStyle = colors.ink;
      g.font = "bold 72px system-ui, sans-serif";
      g.fillText(symbol(s), s.x, y);
      if (s.ready || s.damaged) {
        g.fillRect(s.x + 29, y + 19, 48, 46);
        g.fillStyle = colors.paper;
        g.font = "bold 37px system-ui, sans-serif";
        g.fillText(s.ready ? "✓" : "!", s.x + 53, y + 42);
      }
    }

    const me = view.actors.find((a) => a.id === Campus.you);
    const y = bound(me.y - 42, 58, h - 90);
    const crowded = view.stations.some(
      (s) => Math.abs(s.x - me.x) < 125 && Math.abs(s.y - me.y) < 130,
    );
    const x = crowded
      ? bound(me.x + (me.x < w / 2 ? 178 : -178), 64, w - 64)
      : bound(me.x, 64, w - 64);
    g.strokeStyle = colors.ink;
    g.lineWidth = 8;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(me.x, me.y);
    g.stroke();
    g.fillStyle = colors.paper;
    g.beginPath();
    g.arc(me.x, me.y, 17, 0, 2 * Math.PI);
    g.fill();
    g.stroke();
    g.drawImage(portrait(me.id), x - 48, y - 48, 96, 96);
    g.fillStyle = colors.ink;
    g.fillRect(x - 50, y + 34, 100, 48);
    g.fillStyle = colors.paper;
    g.font = "bold 49px Atkinson, system-ui, sans-serif";
    g.fillText(seats[me.id].name, x, y + 58);
  }
  return {
    prepare,
    render,
    portrait,
    locate,
    pointedStation,
    minimap,
    symbol,
    reset() {
      labels.length = 0;
      hudChanged = true;
      forceCamera = true;
      drawn = false;
    },
  };
})();
