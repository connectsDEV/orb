// A paper school in cutaway. World coordinates are the floor; walls rise towards the top of the page.
globalThis.Scenery = (() => {
  const ink = "#1d3042",
    paper = "#fff0cc";
  let ctx;
  function box(x, y, w, h, color, r = 0, edge = 0) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fillStyle = color;
    ctx.fill();
    if (edge) {
      ctx.lineWidth = edge;
      ctx.strokeStyle = ink;
      ctx.stroke();
    }
  }
  function line(x, y, a, b, c, width = 2) {
    ctx.lineWidth = width;
    ctx.strokeStyle = c;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(a, b);
    ctx.stroke();
  }
  function poly(color, points) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(...points[0]);
    for (let i = 1; i < points.length; i++) ctx.lineTo(...points[i]);
    ctx.closePath();
    ctx.fill();
  }
  function dot(x, y, r, c) {
    ctx.fillStyle = c;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  function grain(x, y) {
    const k = Math.sin(x * 78.223 + y * 17.13) * 21947;
    return k - Math.floor(k);
  }
  function floorTile(room) {
    const { x, y, w, h, id, color } = room;
    ctx.save();
    ctx.translate(x, y);
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.clip();
    const tiled = ["lab", "garden", "hall"].includes(id);
    if (tiled) {
      const colors = {
        lab: ["#b6e4df", "#b2d6cf", "#c0e4d6"],
        garden: ["#dbab7f", "#e0b685", "#eac496"],
        hall: ["#dda576", "#e3ac7c", "#efbe89"],
      }[id];
      const step = id === "hall" ? 72 : 58;
      for (let j = -1; j * step < h; j++)
        for (let i = -1; i * step < w; i++) {
          const ox = i * step + 9,
            oy = j * step + 4;
          box(ox, oy, step, step, colors[(i + j + 4) % 2 ? 0 : grain(i, j) > 0.6 ? 1 : 2]);
          line(ox + 1, oy + 2, ox + step, oy + 2, "#fff5ce6b", 2);
          line(ox, oy, ox + step, oy, "#55473d44", 2);
          line(ox, oy, ox, oy + step, "#5a554533", 1.6);
          if (id === "hall")
            poly("#a37153", [
              [ox - 5, oy],
              [ox, oy - 5],
              [ox + 5, oy],
              [ox, oy + 5],
            ]);
        }
    } else {
      const boards =
        id === "music"
          ? ["#c79994", "#d4a398", "#d09b8e", "#e1b2a2"]
          : id === "library"
            ? ["#ca8656", "#da9660", "#e7a768", "#e4a264"]
            : ["#f7be8a", "#efb783", "#edab72", "#f5c89a"];
      for (let j = 0; j < h; j += 36)
        for (let k = -(j % 180); k < w; k += 180) {
          box(k, j, 180, 36, boards[Math.floor(grain(k, j) * 4)]);
          line(k, j, k + 180, j, "#76493570", 2);
          line(k, j, k, j + 36, "#6b493773", 2);
          line(k + 2, j + 2, k + 178, j + 2, "#ffebbc80");
          const oy = j + 9 + grain(j, k) * 17;
          line(k + 32, oy, k + 60 + grain(k, j) * 90, oy + 0.8, "#985e452e", 1.5);
          dot(k + 6, j + 9, 1.4, "#69463468");
          dot(k + 173, j + 28, 1.4, "#69463468");
        }
    }
    if (id === "hall") {
      const middle = h / 2;
      box(0, middle - 58, w, 124, "#562a2d48");
      box(0, middle - 61, w, 120, "#a84b41");
      box(0, middle - 54, w, 106, "#e96e55");
      for (const n of [-1, 1]) {
        line(0, middle + n * 44, w, middle + n * 44, "#ffdf83", 4);
        line(0, middle + n * 38, w, middle + n * 38, "#fbbe80", 1.5);
      }
      for (let i = 28; i < w; i += 100) {
        poly("#b7433952", [
          [i, middle],
          [i + 12, middle - 12],
          [i + 24, middle],
          [i + 12, middle + 12],
        ]);
        dot(i + 12, middle, 3, "#fff1cd85");
      }
      for (const { x: center, dir: side } of Campus.doors) {
        const ox = center - x,
          oy = side === 1 ? h - 3 : 3;
        box(ox - 66, oy - (side === 1 ? 35 : 0), 132, 35, "#855a49");
        box(ox - 61, oy - (side === 1 ? 32 : -3), 122, 30, "#fff0b9");
        for (let i = -48; i < 59; i += 12)
          line(ox + i, oy - side * 24, ox + i, oy - side * 10, "#b68155", 4);
      }
    } else {
      const px = w * 0.51,
        py = h * 0.58,
        rw = w * 0.62,
        rh = h * 0.54;
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(id === "art" ? -0.04 : 0.014);
      box(-rw / 2 + 5, -rh / 2 + 6, rw, rh, "#35244131", 28);
      box(-rw / 2, -rh / 2, rw, rh, color, 27, 2.5);
      ctx.beginPath();
      ctx.roundRect(-rw / 2 + 10, -rh / 2 + 9, rw - 20, rh - 18, 22);
      ctx.strokeStyle = "#fffbdecc";
      ctx.setLineDash([8, 6]);
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.setLineDash([]);
      for (let k = 0; k < 26; k++) {
        const ox = (grain(k, 2) - 0.5) * (rw - 56),
          oy = (grain(k, 6) - 0.5) * (rh - 47);
        dot(ox, oy, 2.3, "#fff4c986");
      }
      ctx.restore();
      if (id === "art")
        for (let i = 0; i < 9; i++)
          dot(
            191 + i * 9,
            188 + grain(i, 1) * 21,
            2 + (i % 5),
            ["#ee7457", "#fff6db", "#33918e"][i % 3],
          );
      if (id === "music")
        for (let i = 0; i < 5; i++) line(0, 310 + i * 9, w, 310 + i * 9, "#623f6538");
      if (id === "garden")
        for (let k = -1; k <= 5; k++) {
          const a = k * 125;
          poly("#f9f8b74d", [
            [a, 0],
            [a + 99, 0],
            [a - 82, h],
            [a - 180, h],
          ]);
        }
      if (id === "lab")
        for (let i = 0; i < 6; i++) {
          const a = (i * Math.PI) / 3;
          line(
            238 + Math.cos(a) * 42,
            174 + Math.sin(a) * 39,
            238 + Math.cos(a + Math.PI / 3) * 42,
            174 + Math.sin(a + Math.PI / 3) * 39,
            "#3987826a",
            4,
          );
        }
    }
    // Light falling from the windows breaks at each opaque frame.
    for (let i = 43; i < w; i += 281) {
      for (let j = 0; j < 3; j++) {
        const x = i + 36 * j;
        poly("#fff5cc3b", [
          [x, 0],
          [x + 31, 0],
          [x - 52, 172],
          [x - 83, 172],
        ]);
      }
    }
    for (let j = 0; j < (w * h) / 430; j++)
      dot(grain(j, 3) * w, grain(j, 39) * h, grain(j, 2) * 1.4, j % 2 ? "#3527231e" : "#fffbce42");
    const edge = ctx.createLinearGradient(0, 0, 0, 64);
    edge.addColorStop(0, "#2f1c3558");
    edge.addColorStop(1, "#46214d00");
    ctx.fillStyle = edge;
    ctx.fillRect(0, 0, w, 64);
    ctx.restore();
  }
  function pane(x, y, w, h) {
    box(x + 4, y + 4, w, h, "#4f344c47", 6);
    box(x, y, w, h, paper, 5, 2.5);
    box(x + 5, y + 5, w - 10, h - 10, "#86d4e6", 2);
    for (let j = 0; j < 3; j++) {
      const ox = x + 13 + ((j + 1) * (w - 28)) / 4;
      dot(ox, y + h - 14, 9, "#99ce83");
      dot(ox + 7, y + h - 11, 6, "#75af7b");
    }
    line(x + 11, y + h - 18, x + 23, y + 8, "#ffffff7c", 7);
    line(x + w / 2, y + 4, x + w / 2, y + h - 4, paper, 4);
    line(x + 4, y + h * 0.53, x + w - 4, y + h * 0.53, paper, 4);
    box(x - 4, y + h - 4, w + 8, 8, "#f4c87d", 3, 2);
  }
  function plaque(x, y, label, color, stamp = "") {
    const width = label.length * 12 + (stamp ? 56 : 38);
    const left = x - width / 2;
    box(left + 3, y - 12, width, 35, "#1526335e", 6);
    box(left, y - 17, width, 35, "#1d4248", 7, 2.5);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    if (stamp) {
      box(left + 6, y - 11, 24, 23, paper, 3);
      ctx.font = "bold 18px system-ui, sans-serif";
      ctx.fillStyle = ink;
      ctx.fillText(stamp, left + 18, y + 1);
    } else dot(left + 8, y, 3, color);
    dot(x + width / 2 - 8, y, 3, color);
    ctx.font = "800 20px Bricolage, sans-serif";
    ctx.fillStyle = "#fff6cd";
    ctx.fillText(label, x + (stamp ? 12 : 0), y + 1, width - (stamp ? 52 : 23));
  }
  function roomPlaque(x, y, room) {
    const station = Campus.stations.find((s) => s.room === room.id);
    plaque(x, y, room.name, room.color, paintStation.symbol(station));
  }
  function flags(x, y, w) {
    const colors = ["#d75943", "#fbd468", "#5db793", "#88c8df", "#bd6993"];
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + w / 2, y + 28, x + w, y);
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.9;
    ctx.stroke();
    for (let i = 0; i < 6; i++) {
      const a = (i + 0.5) / 6,
        u = x + w * a,
        v = y + 56 * (1 - a) * a;
      poly(ink, [
        [u - 12, v],
        [u + 11, v],
        [u + 1, v + 22],
      ]);
      poly(colors[i % 5], [
        [u - 10, v],
        [u + 9, v],
        [u + 1, v + 18],
      ]);
    }
  }
  function wall(p) {
    const { x, y, w, h } = p;
    if (w < h) {
      box(x + 5, y - 36, w, h + 40, "#4c344688", 2);
      box(x, y - 42, w, h + 42, "#935e54", 3, 2.5);
      box(x - 3, y - 46, w + 5, h + 2, "#ebaf7d", 3, 2.5);
      line(x + 1, y - 43, x + 1, y + h - 50, paper, 3);
      for (let j = y + 67; j < y + h - 41; j += 113) line(x - 3, j, x + w + 3, j, "#6a4b4788");
      return;
    }
    const rise = y === 30 ? 93 : y === 1256 ? 23 : 67;
    box(x + 3, y - rise + 6, w, h + rise, "#28223853", 3);
    box(x, y - rise, w, h + rise, "#f2d09d", 3, 2.5);
    box(x + 1, y - 7, w - 2, h + 6, "#5f9490");
    for (let j = x + 9; j < x + w - 2; j += 16) line(j, y - 6, j, y + h - 3, "#377376", 1.4);
    box(x, y - 10, w, 7, "#bd835c", 2, 1.6);
    box(x, y + h - 6, w, 7, "#955b45", 2, 2);
    box(x - 4, y - rise - 4, w + 8, 13, "#87594e", 3, 2.7);
    line(x, y - rise, x + w, y - rise, "#efb77c", 4);
    for (const j of [x, x + w - 12]) {
      box(j, y - rise + 10, 12, rise + h - 12, "#cb8963", 2, 2);
      line(j + 3, y - rise + 13, j + 3, y + h - 5, "#f3bd82");
    }
    if (y === 30) {
      for (const r of Campus.rooms.slice(0, 3)) {
        const cx = r.x + r.w / 2;
        pane(r.x + 44, y - 76, 101, 59);
        pane(r.x + r.w - 147, y - 76, 101, 59);
        roomPlaque(cx, y - 46, r);
      }
    } else if (y === 450) {
      if (w > 300) {
        const cx = x + w / 2;
        pane(x + 36, y - 50, 79, 36);
        pane(x + w - 115, y - 50, 79, 36);
        flags(cx - 80, y - 55, 160);
      } else plaque(x + w / 2, y - 32, x < 100 ? "WEST" : "EAST", "#f7c559");
    } else if (y === 792) {
      if (x === 548) {
        roomPlaque(x + 135, y - 33, Campus.rooms.find((r) => r.id === "library"));
        roomPlaque(x + w - 135, y - 33, Campus.rooms.find((r) => r.id === "music"));
        flags(x + w / 2 - 87, y - 56, 174);
      } else {
        pane(x + 34, y - 51, 84, 37);
        flags(x + 138, y - 57, w - 160);
      }
    }
  }
  function floor(g) {
    ctx = g;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    box(9, 48, 1760, 1255, "#0c2632b8", 25);
    box(8, 30, 1760, 1264, "#a86242", 16, 4);
    box(9, 32, 1758, 1242, "#f0c28a", 12, 3);
    for (const r of Campus.rooms) floorTile(r);
    for (const p of Campus.props) {
      box(p.x + 5, p.y + 6, p.w + 5, p.h + 5, "#48243937", 9);
      box(p.x, p.y + 3, p.w, p.h, "#6d463339", 8);
    }
    for (const { x, y, dir } of Campus.doors) {
      for (const k of [-12, 0]) {
        line(x - 13, y + dir * k, x, y + dir * (10 + k), "#674e43", 4);
        line(x, y + dir * (10 + k), x + 13, y + dir * k, "#674e43", 4);
      }
    }
    ctx.restore();
  }
  function object(g, p) {
    ctx = g;
    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    if (p.kind === "wall") wall(p);
    else {
      ctx.translate(p.x, p.y);
      if (p.station) paintStation(ctx, p);
      else paintFurniture(ctx, p);
    }
    ctx.restore();
  }
  function life(g, t) {
    ctx = g;
    ctx.save();
    ctx.fillStyle = "#fff3c7b0";
    ctx.beginPath();
    for (let i = 0; i < 105; i++) {
      const x = 43 + ((i * 157) % 1679) + Math.sin(i + t * 0.72) * 12,
        y = 70 + ((i * 229 + t * 12) % 1135);
      ctx.moveTo(x + 1, y);
      ctx.arc(x, y, 1 + (i % 3) * 0.4, 0, 2 * Math.PI);
    }
    ctx.fill();
    ctx.restore();
  }
  return { floor, object, life };
})();
