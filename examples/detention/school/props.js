globalThis.paintFurniture = (() => {
  "use strict";
  const ink = "#213445",
    ivory = "#ffefd3",
    navy = "#304359",
    coral = "#e97d68",
    amber = "#f7ba54";
  const mint = "#a2db9b",
    teal = "#3c948b",
    wood = "#da9963",
    grain = "#f9c790",
    end = "#a65d49";
  const covers = [coral, amber, "#84cdbf", "#798ec4", "#cb9ccd"];
  const green = ["#6aac73", "#89c278", "#b4d986"];
  function shape(c, f) {
    c.fillStyle = f;
    c.fill();
    c.strokeStyle = ink;
    c.stroke();
  }
  function box(c, x, y, w, h, r, f) {
    c.beginPath();
    c.roundRect(x, y, w, h, r);
    shape(c, f);
  }
  function oval(c, x, y, rx, ry, f) {
    c.beginPath();
    c.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    shape(c, f);
  }
  function path(c, f, ...xy) {
    c.beginPath();
    c.moveTo(xy[0], xy[1]);
    for (let i = 2; i < xy.length; i += 2) c.lineTo(xy[i], xy[i + 1]);
    c.closePath();
    shape(c, f);
  }
  function line(c, f, ...xy) {
    c.beginPath();
    c.moveTo(xy[0], xy[1]);
    for (let i = 2; i < xy.length; i += 2) c.lineTo(xy[i], xy[i + 1]);
    c.strokeStyle = f;
    c.stroke();
  }
  function slab(c, w, h, y, top = wood, edge = end) {
    box(c, 0, y + 6, w, h, 5, edge);
    box(c, 0, y, w, h, 5, top);
    line(c, top === wood ? grain : ivory, 7, y + 5, w - 8, y + 5);
  }
  function legs(c, w, h, z, f = end) {
    box(c, 6, -z + 7, 8, z - 7, 2, f);
    box(c, w - 14, -z + 7, 8, z - 7, 2, f);
    box(c, 6, h - z, 9, z, 2, f);
    box(c, w - 15, h - z, 9, z, 2, f);
  }
  function book(c, x, y, w, f) {
    box(c, x, y + 3, w, 15, 3, ivory);
    box(c, x, y, w, 14, 3, f);
    line(c, ivory, x + 5, y + 4, x + 5, y + 10);
  }
  function leaf(c, x, y, dx, dy, f) {
    c.beginPath();
    c.moveTo(x, y);
    c.quadraticCurveTo(x + dx * 0.16 - dy * 0.52, y + dy * 0.16 + dx * 0.52, x + dx, y + dy);
    c.quadraticCurveTo(x + dx * 0.72 + dy * 0.37, y + dy * 0.72 - dx * 0.37, x, y);
    shape(c, f);
  }
  function drum(c, x, y, rx, ry, d, f) {
    box(c, x - rx, y, rx * 2, d + ry, 8, f);
    line(c, ivory, x - rx + 6, y + 5, x - rx + 6, y + d + 1);
    line(c, ivory, x + rx - 6, y + 5, x + rx - 6, y + d + 1);
    oval(c, x, y, rx, ry, ivory);
    line(c, grain, x - rx * 0.55, y - 2, x + rx * 0.34, y - 2);
  }
  return function (c, { kind, w, h }) {
    c.lineWidth = 2.6;
    c.lineJoin = c.lineCap = "round";
    const m = w / 2;
    switch (kind) {
      case "desk":
      case "readingDesk":
      case "labBench": {
        const lab = kind === "labBench",
          reading = kind === "readingDesk",
          z = lab ? 43 : 37;
        legs(c, w, h, z, lab ? navy : end);
        box(c, 9, h - z + 3, w - 18, 13, 3, lab ? teal : end);
        slab(c, w, h, -z, lab ? "#72b9b3" : wood, lab ? navy : end);
        if (lab) {
          box(c, w - 55, h - z - 30, 42, 22, 5, "#567b88");
          box(c, w - 50, h - z - 27, 32, 15, 3, "#395769");
          line(
            c,
            ink,
            w - 31,
            h - z - 25,
            w - 31,
            h - z - 40,
            w - 22,
            h - z - 40,
            w - 22,
            h - z - 35,
          );
          box(c, 16, -43, 13, 24, 3, ivory);
          box(c, 16, -32, 13, 13, 3, teal);
          box(c, 36, -48, 11, 29, 3, ivory);
          box(c, 36, -34, 11, 15, 3, coral);
        } else if (reading) {
          path(c, ivory, m, 0, m - 32, -5, m - 34, -25, m, -19, m + 32, -26, m + 34, -6);
          line(c, end, m, -18, m, 0);
          line(c, "#c5a57e", m - 27, -19, m - 7, -15);
          line(c, "#c5a57e", m + 8, -15, m + 27, -20);
          book(c, w - 41, 5, 31, teal);
        } else {
          book(c, 18, -24, 45, coral);
          path(c, ivory, w - 39, -23, w - 19, -25, w - 15, -7, w - 34, -5);
          line(c, navy, w - 34, -15, w - 23, -16);
        }
        break;
      }
      case "easel":
        path(c, end, m + 2, -61, m + 10, -61, w - 3, h - 12, w - 11, h - 11);
        path(c, wood, m - 4, -78, m + 4, -78, 24, h - 1, 14, h - 1);
        path(c, wood, m + 1, -76, m + 9, -76, w - 8, h, w - 18, h);
        box(c, 8, -63, w - 21, 56, 2, end);
        box(c, 5, -67, w - 21, 55, 2, ivory);
        path(c, "#f3b378", 12, -20, 27, -38, 42, -28, 55, -45, w - 23, -20);
        oval(c, 27, -51, 6, 6, amber);
        box(c, 1, -13, w - 11, 8, 3, wood);
        line(c, teal, 17, -13, 34, -15);
        break;
      case "stool":
        legs(c, w, h, 24);
        line(c, end, 12, h - 12, w - 11, h - 12);
        oval(c, m, h / 2 - 21, m, h / 2 - 2, end);
        oval(c, m, h / 2 - 26, m, h / 2 - 2, wood);
        line(c, grain, 12, -14, 24, -15, 31, -12);
        break;
      case "paintShelf":
      case "bookshelf":
      case "cabinet":
      case "trophy": {
        const cabinet = kind === "cabinet",
          glass = kind === "trophy",
          paints = kind === "paintShelf";
        const z = paints ? 56 : glass ? 82 : 79,
          face = h - z;
        box(c, 2, face, w - 4, z, 4, cabinet ? teal : end);
        box(c, 7, face + 6, w - 14, z - 14, 3, glass ? "#528c99" : cabinet ? "#336f75" : "#744846");
        if (cabinet) {
          for (let i = 0; i < 2; i++) {
            const x = 8 + i * (m - 5);
            box(c, x, face + 8, m - 11, z - 18, 4, "#7bbab2");
            box(c, x + 5, face + 15, m - 21, 22, 3, "#477c8a");
            line(c, ivory, x + 7, face + 19, x + 15, face + 16);
            oval(c, x + (i ? 8 : m - 19), face + 48, 3, 3, amber);
          }
        } else if (glass) {
          for (let i = 0; i < 3; i++) {
            const x = 27 + (i * (w - 54)) / 2,
              y = face + 35 - (i === 1 ? 8 : 0);
            oval(c, x, y - 12, 15, 8, grain);
            path(
              c,
              amber,
              x - 11,
              y - 21,
              x + 11,
              y - 21,
              x + 8,
              y - 7,
              x + 4,
              y - 2,
              x + 3,
              y + 7,
              x + 10,
              y + 8,
              x + 10,
              y + 13,
              x - 10,
              y + 13,
              x - 10,
              y + 8,
              x - 3,
              y + 7,
              x - 4,
              y - 2,
              x - 8,
              y - 7,
            );
            line(c, ivory, x - 6, y - 17, x - 4, y - 10);
          }
          box(c, 6, face + 52, w - 12, 20, 2, navy);
          box(c, m - 20, face + 57, 40, 10, 2, amber);
        } else {
          for (let row = 0; row < 2; row++) {
            const foot = face + Math.round(z * (row === 0 ? 0.49 : 0.89));
            for (let x = 12, i = 0; x + 10 < w - 10; x += paints ? 20 : 14, i++) {
              const bh = paints ? 13 + (i % 2) * 4 : 18 + ((i * 7 + row * 3) % 13);
              box(
                c,
                x,
                foot - bh,
                paints ? 13 : 10,
                bh,
                paints ? 3 : 1,
                covers[(i + row * 2) % covers.length],
              );
              line(c, ivory, x + 3, foot - bh + 5, x + 7, foot - bh + 5);
            }
            box(c, 4, foot, w - 8, 6, 2, wood);
          }
        }
        slab(c, w, h, -z, cabinet ? "#a0d0c0" : wood, cabinet ? teal : end);
        break;
      }
      case "globe": {
        oval(c, m, h - 11, 22, 9, end);
        box(c, m - 4, h - 37, 8, 25, 2, wood);
        const y = h - 59;
        oval(c, m, y, 27, 30, amber);
        oval(c, m, y - 3, 22, 22, "#78bdd1");
        path(
          c,
          mint,
          m - 19,
          y - 14,
          m - 7,
          y - 23,
          m + 3,
          y - 14,
          m - 1,
          y - 7,
          m - 10,
          y - 6,
          m - 13,
          y + 1,
          m - 19,
          y - 5,
        );
        path(c, mint, m + 7, y - 1, m + 18, y - 6, m + 20, y + 5, m + 11, y + 17, m + 5, y + 13);
        line(c, ivory, m - 13, y - 17, m - 8, y - 20);
        break;
      }
      case "planter":
      case "tree": {
        const tree = kind === "tree",
          rim = tree ? h - 28 : h - 34;
        path(c, coral, 0, rim, w, rim, w - 8, h - 6, w - 14, h, 14, h, 8, h - 6);
        box(c, 0, rim - 13, w, 20, 7, wood);
        box(c, 5, rim - 10, w - 10, 12, 5, "#755049");
        line(c, grain, 9, rim + 10, 15, h - 8, w - 16, h - 8);
        if (tree) {
          path(
            c,
            end,
            m - 5,
            rim - 2,
            m - 6,
            rim - 41,
            m - 23,
            rim - 60,
            m - 18,
            rim - 65,
            m - 3,
            rim - 50,
            m + 12,
            rim - 74,
            m + 17,
            rim - 70,
            m + 5,
            rim - 40,
            m + 5,
            rim - 2,
          );
          oval(c, m + 13, rim - 54, 20, 23, green[0]);
          oval(c, m - 14, rim - 54, 21, 21, green[0]);
          oval(c, m + 2, rim - 74, 25, 24, green[1]);
          leaf(c, m - 8, rim - 74, 11, -14, green[2]);
          leaf(c, m + 8, rim - 67, 12, -9, green[2]);
        } else {
          for (let x = 16, i = 0; x < w - 10; x += 26, i++) {
            const y = rim - 6 - (i % 2) * 5;
            leaf(c, x, y, -16, -23, green[0]);
            leaf(c, x, y, 13, -28, green[i % 3]);
            leaf(c, x, y, -3, -37 - (i % 3) * 4, green[2]);
            if (i % 2 === 0) {
              oval(c, x + 9, y - 26, 6, 6, coral);
              oval(c, x + 9, y - 26, 2, 2, amber);
            }
          }
        }
        break;
      }
      case "lockers": {
        const z = 86,
          face = h - z,
          unit = (w - 8) / 4;
        box(c, 0, face, w, z, 4, navy);
        for (let i = 0; i < 4; i++) {
          const x = 5 + i * unit;
          box(c, x, face + 5, unit - 3, z - 12, 3, i % 2 ? "#81adaf" : "#679ca6");
          for (let j = 0; j < 3; j++)
            line(c, navy, x + 6, face + 13 + j * 5, x + unit - 9, face + 13 + j * 5);
          box(c, x + unit - 12, face + 37, 4, 12, 1, ivory);
        }
        slab(c, w, h, -z, "#94c4c6", navy);
        break;
      }
      case "bench":
        legs(c, w, h, 24);
        slab(c, w, h, -24);
        line(c, end, 3, h / 2 - 24, w - 3, h / 2 - 24);
        line(c, grain, 14, h - 30, w - 18, h - 30);
        break;
      case "sofa":
        legs(c, w, h, 17, navy);
        slab(c, w, h, -16, "#aa6d91", "#733f68");
        box(c, 4, -46, w - 8, 49, 11, "#96648e");
        box(c, 11, -42, m - 13, 36, 10, "#c78bab");
        box(c, m + 2, -42, m - 13, 36, 10, "#c78bab");
        box(c, 8, -7, m - 8, h - 14, 9, "#d597b4");
        box(c, m, -7, m - 8, h - 14, 9, "#d597b4");
        box(c, 0, -18, 19, h - 3, 8, "#b97ca1");
        box(c, w - 19, -18, 19, h - 3, 8, "#b97ca1");
        path(c, amber, 22, -12, 28, -31, 49, -23, 44, -5);
        line(c, ivory, 27, -13, 31, -25, 43, -21);
        break;
      case "piano": {
        legs(c, w, h, 38, navy);
        slab(c, w, h - 20, -52, "#655773", navy);
        slab(c, w, h - 31, -78, "#81708c", "#584961");
        box(c, 7, h - 71, w - 14, 23, 3, ivory);
        const key = (w - 14) / 17;
        for (let i = 1; i < 17; i++) {
          const x = 7 + i * key;
          line(c, "#928496", x, h - 70, x, h - 49);
          if (i % 7 !== 3 && i % 7 !== 5) box(c, x - 2, h - 70, 4, 12, 1, navy);
        }
        box(c, m - 19, -69, 38, 20, 3, navy);
        path(c, ivory, m - 16, -55, m - 15, -74, m, -71, m + 15, -74, m + 16, -55);
        line(c, end, m, -69, m, -56);
        break;
      }
      case "drums": {
        line(c, ink, w - 20, h - 10, w - 20, -28);
        line(c, ink, w - 31, h - 6, w - 20, h - 17, w - 9, h - 6);
        oval(c, w - 20, -29, 19, 6, amber);
        oval(c, w - 20, -33, 5, 2, grain);
        drum(c, 25, 12, 20, 10, 22, coral);
        drum(c, 56, -5, 18, 9, 18, coral);
        oval(c, 70, h - 29, 28, 28, end);
        oval(c, 63, h - 29, 28, 28, coral);
        oval(c, 63, h - 29, 23, 23, ivory);
        oval(c, 71, h - 22, 4, 4, navy);
        break;
      }
      case "guitar": {
        line(c, navy, 9, h - 1, m, h - 14, w - 4, h - 1);
        line(c, navy, m, h - 14, m, -7);
        c.save();
        c.translate(m - 7, h - 22);
        c.rotate(0.27);
        box(c, -5, -75, 10, 68, 2, end);
        box(c, -7, -86, 14, 17, 3, wood);
        for (let y = -83; y <= -73; y += 5) line(c, ink, -10, y, 10, y);
        c.beginPath();
        c.moveTo(-9, -22);
        c.bezierCurveTo(-20, -23, -21, -10, -14, -6);
        c.bezierCurveTo(-9, -1, -22, 2, -21, 12);
        c.bezierCurveTo(-22, 32, 22, 32, 21, 12);
        c.bezierCurveTo(22, 2, 9, -1, 14, -6);
        c.bezierCurveTo(21, -10, 20, -23, 9, -22);
        c.closePath();
        shape(c, wood);
        oval(c, 0, -2, 7, 7, end);
        box(c, -8, 13, 16, 4, 1, navy);
        c.lineWidth = 1.2;
        for (let x = -3; x <= 3; x += 3) line(c, ivory, x, -73, x, 14);
        c.restore();
        break;
      }
    }
  };
})();
