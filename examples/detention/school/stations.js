globalThis.paintStation = (() => {
  const ink = "#213445",
    ivory = "#ffefd3";
  const finishes = {
    paint: ["#edaf79", "#b87552", "#80504e", "#dc685c"],
    science: ["#b2dcd0", "#549d9c", "#306772", "#32887d"],
    plants: ["#e4b480", "#b37b50", "#775544", "#52856a"],
    books: ["#e9bd74", "#bf8252", "#8d574d", "#356b78"],
    music: ["#d5b5a4", "#a67b84", "#654e6d", "#775a90"],
    bell: ["#a27f71", "#765665", "#4f405c", "#c88751"],
  };

  function renderStation(ctx, p) {
    const [top, front, side, frame] = finishes[p.kind];
    const w = p.w,
      h = p.h,
      edge = h - 34;
    ctx.lineJoin = ctx.lineCap = "round";
    function path(fill, draw, stroke = ink, width = 2.6) {
      ctx.beginPath();
      draw();
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      if (stroke) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = width;
        ctx.stroke();
      }
    }
    function poly(fill, ...xy) {
      path(fill, () => {
        ctx.moveTo(xy[0], xy[1]);
        for (let i = 2; i < xy.length; i += 2) ctx.lineTo(xy[i], xy[i + 1]);
        ctx.closePath();
      });
    }
    function line(color, width, ...xy) {
      path(
        null,
        () => {
          ctx.moveTo(xy[0], xy[1]);
          for (let i = 2; i < xy.length; i += 2) ctx.lineTo(xy[i], xy[i + 1]);
        },
        color,
        width,
      );
    }
    function oval(x, y, rx, ry, color, stroke = ink, width = 2) {
      path(color, () => ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2), stroke, width);
    }
    function rect(x, y, width, height, r, color, stroke = ink) {
      path(color, () => ctx.roundRect(x, y, width, height, r), stroke);
    }
    function shelf() {
      poly(side, 3, edge + 4, 13, edge + 11, 13, h - 11, 4, h - 6);
      poly(side, w - 12, edge + 4, w - 3, edge + 1, w - 3, h - 12, w - 11, h - 7);
      if (p.kind === "books") poly(front, 10, h - 16, w - 9, h - 16, w - 17, h - 6, 14, h - 6);
      for (const x of [12, w - 26]) {
        rect(x, edge + 4, 11, 27, 3, frame);
        line("#ffffff55", 1.5, x + 3, edge + 15, x + 3, edge + 25);
        if (p.kind === "books") oval(x + 6, h - 2, 6, 6, side);
      }
      poly(top, 0, edge, 10, -26, w - 3, -26, w, edge, w - 5, edge + 3, 5, edge + 3);
      poly(front, 0, edge, w - 5, edge, w - 5, edge + 12, 5, edge + 12, 0, edge + 8);
      poly(side, w - 5, edge, w, edge - 4, w, edge + 7, w - 5, edge + 12);
      line(ivory, 1.7, 5, edge + 3, w - 12, edge + 3);
      rect(w / 2 - 19, edge + 2, 38, 14, 2, ivory);
      ctx.font = "bold 14px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = ink;
      ctx.fillText(symbols[p.kind], w / 2, edge + 9);
    }
    function paint() {
      // A thumb hole and separate daubs make the lopsided board read as a palette.
      const outline = () => {
        ctx.moveTo(13, -14);
        ctx.bezierCurveTo(12, -44, 44, -55, 75, -39);
        ctx.bezierCurveTo(89, -32, 71, -26, 83, -19);
        ctx.bezierCurveTo(110, -1, 26, 30, 13, -14);
        ctx.closePath();
      };
      ctx.save();
      ctx.translate(0, 5);
      path("#9e5e50", outline);
      ctx.restore();
      path("#ffd49a", outline);
      oval(72, -14, 8, 5, "#8e5946");
      for (const [x, y, c] of [
        [25, -21, "#df625d"],
        [39, -34, "#f1aa49"],
        [58, -36, "#fbec73"],
        [32, -7, "#428f9c"],
        [50, 0, "#69b482"],
      ]) {
        oval(x, y, 8, 6, c, ink, 1.5);
        line(ivory, 1.5, x - 3, y - 2, x, y - 3);
      }
      for (const [x, y, dx, c] of [
        [105, -23, -13, "#dc6559"],
        [115, -20, 2, "#f4b448"],
        [122, -21, 16, "#70bdb4"],
      ]) {
        line(ink, 6, x, y + 13, x + dx, y - 42);
        line("#b57251", 3, x, y + 13, x + dx, y - 42);
        poly(
          c,
          x + dx - 4,
          y - 39,
          x + dx - 4,
          y - 49,
          x + dx + 2,
          y - 55,
          x + dx + 5,
          y - 44,
          x + dx + 2,
          y - 38,
        );
      }
      path("#689ead", () => {
        ctx.moveTo(94, -22);
        ctx.lineTo(133, -22);
        ctx.lineTo(128, 8);
        ctx.quadraticCurveTo(114, 16, 100, 7);
        ctx.closePath();
      });
      path(
        null,
        () => {
          ctx.moveTo(95, -22);
          ctx.quadraticCurveTo(113, -10, 132, -22);
        },
        ink,
        2,
      );
      line("#c6e4cd", 3, 102, -15, 106, 4);
    }
    function science() {
      for (const [x, y, s, glass, liquid] of [
        [42, 4, 1.15, "#c1e5ca", "#43bb9e"],
        [103, 9, 0.86, "#d8eef1", "#83a5e4"],
      ]) {
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(s, s);
        const flask = () => {
          ctx.moveTo(-9, -69);
          ctx.lineTo(-9, -46);
          ctx.lineTo(-26, -12);
          ctx.quadraticCurveTo(-32, -1, -19, 1);
          ctx.lineTo(19, 1);
          ctx.quadraticCurveTo(32, -1, 26, -12);
          ctx.lineTo(9, -46);
          ctx.lineTo(9, -69);
          ctx.closePath();
        };
        path(glass, flask);
        path(liquid, () => {
          ctx.moveTo(-20, -22);
          ctx.bezierCurveTo(-6, -30, 7, -15, 20, -23);
          ctx.lineTo(27, -8);
          ctx.quadraticCurveTo(31, 1, 17, 1);
          ctx.lineTo(-17, 1);
          ctx.quadraticCurveTo(-31, 1, -27, -8);
          ctx.closePath();
        });
        rect(-13, -74, 26, 9, 3, glass);
        line(ivory, 3, -13, -36, -20, -21);
        for (const [bx, by, r] of [
          [-9, -13, 3],
          [2, -29, 4],
          [11, -9, 2],
        ])
          oval(bx, by, r, r, ivory, null);
        for (let i = 0; i < 3; i++)
          line("#33596b", 1.5, 17 + i * 2, -29 + i * 6, 12 + i * 2, -29 + i * 6);
        ctx.restore();
      }
    }
    function plants() {
      function sprout(x, y, size, greens) {
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(size, size);
        path("#d48258", () => {
          ctx.moveTo(-21, -22);
          ctx.lineTo(-15, -1);
          ctx.quadraticCurveTo(0, 8, 15, -1);
          ctx.lineTo(21, -22);
          ctx.closePath();
        });
        oval(0, -22, 23, 9, "#eca871");
        oval(0, -22, 17, 5, "#695047", null);
        path(
          null,
          () => {
            ctx.moveTo(1, -22);
            ctx.quadraticCurveTo(-8, -40, 2, -64);
          },
          "#2a6257",
          4,
        );
        for (const [lx, ly, dir, c] of [
          [0, -39, -1, greens[0]],
          [-2, -52, 1, greens[1]],
          [1, -60, -1, greens[1]],
        ]) {
          path(c, () => {
            ctx.moveTo(lx, ly);
            ctx.bezierCurveTo(
              lx - dir * 4,
              ly - 14,
              lx + dir * 18,
              ly - 25,
              lx + dir * 28,
              ly - 21,
            );
            ctx.quadraticCurveTo(lx + dir * 24, ly + 1, lx, ly);
            ctx.closePath();
          });
          line("#e4efb5", 1.5, lx + dir * 5, ly - 4, lx + dir * 17, ly - 14);
        }
        line("#ffbc86", 2, -15, -13, -12, -4);
        ctx.restore();
      }
      sprout(102, 0, 0.94, ["#509d75", "#75bd84"]);
      sprout(56, 10, 1.08, ["#68a962", "#a7ce6b"]);
      path(null, () => ctx.ellipse(12, -9, 11, 12, 0, 0, Math.PI * 2), ink, 5);
      poly("#6fb5bb", 25, -2, 38, -10, 46, -25, 53, -21, 48, -9, 28, 7);
      oval(50, -23, 6, 4, "#c2d5ab");
      rect(8, -17, 25, 30, 7, "#6fb5bb");
      oval(20, -17, 12, 5, "#385f6c");
      line("#bddcc7", 2, 13, -10, 13, 5);
    }
    function books() {
      for (const [x, y, angle, height, c] of [
        [23, 12, -0.18, 48, "#d37168"],
        [40, 12, 0.03, 63, "#509b9a"],
        [60, 12, 0.02, 55, "#ecaa4d"],
        [80, 12, -0.28, 46, "#8d78ad"],
      ]) {
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(angle);
        poly(c, -8, 0, -8, -height, 1, -height - 6, 14, -height - 6, 14, -7, 7, 0);
        poly(ivory, -4, -height, 3, -height - 4, 11, -height - 4, 5, -height);
        rect(-8, -height, 14, height, 3, c);
        line(ivory, 2, -5, -height + 8, 3, -height + 8);
        line(ivory, 2, -5, -10, 3, -10);
        ctx.restore();
      }
      for (const [x, y, c] of [
        [94, 11, "#497786"],
        [89, 1, "#dd7d62"],
        [97, -9, "#7fa675"],
      ]) {
        poly(c, x, y, x + 35, y, x + 43, y - 9, x + 7, y - 9);
        rect(x, y, 35, 8, 2, c);
        line(ivory, 3, x + 4, y + 4, x + 31, y + 4);
      }
    }
    function music() {
      for (const x of [14, w - 14]) {
        oval(x, -4, 9, 4, side);
        rect(x - 4, -68, 8, 64, 3, frame);
      }
      rect(9, -71, w - 18, 10, 4, "#c18464");
      line(ivory, 1.6, 15, -68, w - 15, -68);
      let i = 0;
      for (const c of ["#e27b72", "#eda257", "#f3ca6b", "#9fc27e", "#6db5ad", "#84a1d3"]) {
        const x = 28 + i * 17,
          tip = -4 - i * 6;
        line(ink, 2, x, -60, x, -51);
        rect(x - 5, -52, 10, 52 + tip, 3, c);
        line(ivory, 1.6, x - 2, -48, x - 2, tip - 5);
        i++;
      }
      line(ink, 6, 72, 16, 109, 5);
      line("#da9a66", 3, 72, 16, 109, 5);
      oval(110, 4, 8, 6, "#a884bd");
    }
    function bell() {
      const x = w / 2;
      oval(x, 10, 38, 12, "#60465c");
      oval(x, 5, 36, 9, "#b37959");
      path("#e9a642", () => {
        ctx.moveTo(x - 33, -1);
        ctx.quadraticCurveTo(x - 21, -10, x - 20, -33);
        ctx.bezierCurveTo(x - 19, -58, x + 19, -58, x + 20, -33);
        ctx.quadraticCurveTo(x + 21, -10, x + 33, -1);
        ctx.closePath();
      });
      path(
        "#c17b3c",
        () => {
          ctx.moveTo(x + 9, -48);
          ctx.quadraticCurveTo(x + 9, -19, x + 24, -3);
          ctx.lineTo(x + 31, -2);
          ctx.quadraticCurveTo(x + 19, -18, x + 18, -31);
          ctx.quadraticCurveTo(x + 17, -42, x + 9, -48);
        },
        null,
      );
      oval(x, 0, 34, 9, "#ffca63");
      oval(x, 2, 24, 4, "#926347", null);
      rect(x - 3, -58, 6, 9, 2, "#b97941");
      oval(x, -60, 10, 5, "#ffce66");
      path(
        null,
        () => {
          ctx.moveTo(x - 13, -31);
          ctx.quadraticCurveTo(x - 13, -41, x - 6, -44);
        },
        ivory,
        3.4,
      );
    }
    shelf();
    switch (p.kind) {
      case "paint":
        paint();
        break;
      case "science":
        science();
        break;
      case "plants":
        plants();
        break;
      case "books":
        books();
        break;
      case "music":
        music();
        break;
      case "bell":
        bell();
        break;
    }
  }

  const symbols = {
    paint: "◇",
    science: "△",
    plants: "✿",
    books: "▤",
    music: "♪",
    bell: "◎",
  };
  return Object.assign(renderStation, { symbol: (station) => symbols[station.kind] });
})();
