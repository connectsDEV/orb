globalThis.Cast = (() => {
  "use strict";

  const ink = "#17283a";
  const paper = "#fff2d7";
  const pink = "#eb8f88";
  const TAU = Math.PI * 2;
  const path = (d) => new Path2D(d);

  function paint(ctx, shape, fill, stroke = ink, width = 2.25) {
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill(shape);
    }
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = width;
      ctx.stroke(shape);
    }
  }

  function oval(ctx, x, y, rx, ry, fill, stroke = null, width = 1.5) {
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, TAU);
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

  // Fur, cut-paper underside, top light, coat, coat fold, trim, shoes.
  const palettes = [
    null,
    ["#bb6548", "#8a4439", "#ecaa76", "#298c82", "#20645f", "#ffd06e", "#653b4c"],
    ["#f0ad52", "#be693d", "#ffdb80", "#345a8b", "#263f66", "#a8d4e9", "#ba5946"],
    ["#ec7b4c", "#b7533c", "#ffb482", "#54815e", "#365a4f", "#ffc762", "#413b52"],
    ["#a4aabf", "#727b96", "#d9deeb", "#5763aa", "#404978", "#f5b66b", "#493e69"],
    ["#f1dbe0", "#c795ae", "#ffefe7", "#a74d79", "#772f64", "#f7bd65", "#714c88"],
    ["#414152", "#313448", "#888395", "#36768c", "#2a536d", "#ed9b73", "#5f475c"],
    ["#c7875c", "#97583e", "#eaae78", "#3c7970", "#295857", "#ffc477", "#a8534b"],
  ];

  // Individual proportions and cadence preserve silhouettes below the head, too.
  const build = [
    null,
    [1.02, 86, 3.0],
    [1.08, 94, 3.8],
    [0.94, 93, 3.2],
    [1.0, 91, 3.4],
    [0.91, 81, 4.6],
    [0.94, 96, 2.6],
    [1.13, 83, 2.8],
  ];

  // Each has two hand-cut head outlines: facing the camera and facing the aisle.
  // Rear views use the same ear silhouettes but expose nape instead of face layers.
  const heads = [
    null,
    [
      path("M-27-8Q-28-22-12-24L-5-21 1-25 7-22Q27-23 28-8L29 6Q27 24 1 26-24 26-29 9Z"),
      path("M-21-16Q-12-25 1-22 18-24 24-11L24-3 29 6 24 15Q18 25 1 25-18 25-24 10Z"),
      -67,
      0,
    ],
    [
      path("M-26-4Q-26-20-9-24-6-29 0-30L-2-25 10-27 8-23Q25-21 27-8L28 7Q25 24 1 26-24 26-28 11Z"),
      path(
        "M-24-7Q-22-21-7-24L0-29 1-25 10-26 9-23Q25-22 25-6L25 0Q36 0 36 11 34 23 14 25L-4 26Q-24 23-26 8Z",
      ),
      -67,
      1,
    ],
    [
      path(
        "M-26-9Q-21-24-4-23L0-27 5-23Q24-23 28-7L34 6 29 8 32 14 24 13Q15 24 1 27-14 24-24 14L-32 15-30 9-35 7Z",
      ),
      path(
        "M-25-10Q-20-23-5-24L0-28 4-24Q19-25 24-10L28 0 36 9Q35 16 20 18L8 26Q-9 25-21 16L-29 18-26 12-32 11Z",
      ),
      -68,
      1,
    ],
    [
      path(
        "M-29-7Q-26-22-8-24L-3-23 3-26 6-23Q25-22 29-7L34 6 29 7 32 14 25 13Q15 25 0 26-17 25-26 14L-33 15-30 8-35 8Z",
      ),
      path(
        "M-27-8Q-23-24-7-24L0-27 3-24Q21-23 25-9L25 0Q36 6 34 12L26 17Q16 25 1 26-15 24-23 16L-31 17-27 11-33 10Z",
      ),
      -67,
      1,
    ],
    [
      path(
        "M-25-9Q-22-20-9-23L-5-26-2-23 6-26 6-23Q23-23 26-8L27 1Q34 6 31 15 26 26 1 26-25 26-31 16-35 6-27 1Z",
      ),
      path(
        "M-24-9Q-21-22-7-23L0-26 2-23Q19-23 24-8L25 0Q33 2 34 12 32 24 13 25-9 29-22 18-29 12-26 3Z",
      ),
      -62,
      0,
    ],
    [
      path(
        "M-27-9Q-19-23-5-23L1-27 5-23Q20-24 28-7L34 5 29 7 31 13 25 12Q19 24 1 26-19 25-26 13L-32 14-29 8-35 7Z",
      ),
      path(
        "M-25-10Q-20-23-7-23L1-27 3-23Q20-23 25-10L25-2Q29 3 34 5L30 9 33 12 27 12Q17 25 0 26-16 24-23 15L-30 15-27 10-32 9Z",
      ),
      -68,
      0,
    ],
    [
      path(
        "M-27 10Q-31-5-24-16-18-25-6-24L0-27-1-23 8-26 8-23Q24-23 28-10L30 11Q29 26 3 28-24 28-27 10Z",
      ),
      path(
        "M-25 10Q-30-6-22-17-15-25-4-24L2-27 1-23 9-25 8-22Q19-22 24-14L32-10Q37-4 36 10 35 25 11 27-17 30-25 10Z",
      ),
      -67,
      1,
    ],
  ];

  // Ear attachment is explicit; tilting the cutout at the root keeps the silhouette joined.
  const ears = [
    null,
    [path("M-6 7Q-16-3-14-17-5-14 7-7 7 2-6 7Z"), path("M-9-11Q-3-9 2-6L-6 0Z"), -17, -15, 10, -15],
    [
      path("M-3-11Q-14-10-17 2-21 16-15 22-6 25 0 11L8-9Z"),
      path("M-13 1Q-16 10-15 16-12 19-9 8L-6-5Z"),
      -17,
      -11,
      -1,
      -10,
    ],
    [path("M-5 11Q-16-3-14-20 0-17 10 1L3 9Z"), path("M-10-14Q-3-10 3-2L-6 5Z"), -16, -15, -5, -16],
    [
      path("M0 9Q-14 8-15-6-15-17-6-18 4-19 12-6L9 5Z"),
      path("M-6 3Q-12-2-11-9-8-16 2-8L5-4Z"),
      -17,
      -10,
      5,
      -13,
    ],
    [
      path("M-3 10Q-15 1-15-16-16-29-9-31-1-33 5-16 10-3 8 6Z"),
      path("M-6 3Q-12-8-11-21-11-27-8-27-2-24 2-7L3 3Z"),
      -10,
      -13,
      1,
      -12,
    ],
    [
      path("M-5 9Q-16 0-13-18 1-15 9 0L4 9Z"),
      path("M-6 2Q-11-4-10-12-3-9 4-2Z"),
      -17,
      -14,
      -3,
      -15,
    ],
    [
      path("M0 7Q-14 7-15-3-16-11-9-14 1-16 8-5L6 3Z"),
      path("M-7 1Q-13-1-10-8-4-11 2-4Z"),
      -17,
      -12,
      1,
      -14,
    ],
  ];
  const foxEarTip = path("M-14-20Q-7-19-1-13L-10-6Q-15-11-14-20Z");
  const catEarRing = path("M-11-9Q-19-9-16-3-14 0-9-2");
  const rabbitRibbon = path(
    "M-2-3Q-8-13-10-9L-14-3Q-15 0-4 1L-9 8-4 9 1 2 5 7 9 5 5 0Q15 0 13-4L9-10Q6-10 1-3Z",
  );

  function ear(ctx, id, x, y, flip, tilt, back, adorn) {
    const [shape, inside] = ears[id];
    const [fur, shade, light] = palettes[id];
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(flip, 1);
    ctx.rotate(tilt);
    paint(ctx, shape, id === 2 ? shade : fur);
    if (id === 3) paint(ctx, foxEarTip, "#644355", null);
    if (!back) paint(ctx, inside, id === 2 ? fur : id === 1 ? "#e8b079" : "#de9a9d", null);
    else paint(ctx, inside, null, id === 2 ? fur : light, 1.2);
    if (adorn && id === 6) paint(ctx, catEarRing, null, "#ffcf74", 2.35);
    if (adorn && id === 5) {
      ctx.translate(-4, -9);
      paint(ctx, rabbitRibbon, "#f1a65e", ink, 1.4);
      oval(ctx, 0, -1, 2.8, 2.4, paper, ink, 1);
    }
    ctx.restore();
  }

  const headShadow = path("M-26 7Q-12 23 10 20 25 18 29 8 27 24 2 25-20 25-26 16Z");
  const profileShadow = path("M-24 9Q-11 24 12 20 26 18 31 12 25 24 4 25-15 25-24 14Z");
  const crown = path("M-20-12Q-16-17-10-18M9-18Q15-17 19-13");
  const profileCrown = path("M-17-14Q-9-20-2-18M6-19l7 2");
  const nape = path("M-13 14l4 2m3-4 4 3m5 1 4-3m4 1 4-3");
  const owlNape = path("M-12-3q4 5 8 1m5-1q4 5 9 0m-17 8q5 5 9 0m4 3 3-2");
  const rearCombs = [
    null,
    path("M-19-8q4 4 9 0m0 5q4 4 9 0m2-5q4 4 9 0m1 7 5-3"),
    path("M-11-15q6-6 12-6m-5 9q7-5 12-5m-3 9 7-3"),
    path("M-14 8Q-7 10-4 16M0 6l4 10m4-7q5 1 9 5"),
    path("M-18 1l9 5m-1-8 8 6M3 4l8-5m1 6 7-4"),
    path("M-10-9q2 4 7 5m4-6q0 4 6 6"),
    path("M-14-9l8 6m1-12 7 9m2-6 8 6"),
    path("M-14 2l7 2m3-7 7 1m1 6 7-2"),
  ];
  const portraitCut = path("M-43-43H43V35Q25 43 0 43T-43 35Z");
  const owlMask = path(
    "M0-6Q-9-20-21-12-30-6-24 8-20 18-10 17-4 16 0 12 4 16 10 17 21 18 25 7 30-7 20-13 9-20 0-6Z",
  );
  const owlSide = path("M7-12Q19-16 24-5 30 9 20 16 8 20 1 11-5-2 7-12Z");
  const dogMuzzle = path("M-19 12Q-17 3 0 4 18 3 20 12 20 22 0 24-19 24-19 12Z");
  const dogSide = path("M11 9Q17 0 30 3 39 4 35 15 32 23 15 22 8 20 11 9Z");
  const foxMask = path(
    "M-32 8Q-21 0-9 8L0 14 9 8Q22 1 31 8L28 10 31 13 24 12Q14 23 0 26-15 23-25 13L-31 14-28 9Z",
  );
  const foxSide = path(
    "M-26 9Q-16 2-7 9 5 17 14 11L30 5 36 9Q34 15 19 17L8 25Q-8 24-21 15L-28 16Z",
  );
  const raccoonMask = path(
    "M-32 7Q-28-10-14-12-7-13 0-5 8-13 15-12 29-11 32 7L28 8 31 13 25 12Q14 19 0 10-16 19-25 13L-31 14-28 9Z",
  );
  const raccoonSide = path(
    "M-24 6Q-18-2-13 0L-10 6Q1-13 15-12 25-11 25 0L31 5Q22 15 9 13-3 13-11 10L-19 14-25 12Z",
  );
  const raccoonMuzzle = path("M-17 16Q-7 9 0 11 9 9 18 16 13 23 0 24-13 24-17 16Z");
  const raccoonSideMuzzle = path("M9 17Q15 9 26 7L34 11Q30 20 20 21 13 22 9 17Z");
  const rabbitMuzzle = path("M-20 13Q-11 7 0 12 13 7 21 13 19 23 0 25-16 24-20 13Z");
  const rabbitSide = path("M11 13Q21 5 31 8 36 15 29 21 21 25 11 22Z");
  const catMask = path(
    "M-32 8Q-23-9-12-9-6-8 1 2 9-9 17-7 25-5 32 6L28 7 30 12 24 11Q17 23 1 25-16 24-25 12L-31 13Z",
  );
  const catSide = path(
    "M-23 11Q-13 4-7 8 0 13 6 11 13-3 25 0L33 5 29 9 31 11 26 11Q15 24 1 25-12 22-23 14Z",
  );
  const capyMuzzle = path("M-21 13Q-23-1-11-3 0-5 11-3 23-1 22 13 23 24 1 25-21 25-21 13Z");
  const capySide = path("M11 14Q8 2 17-5 26-11 32-7 37-3 35 11 33 23 20 24 10 23 11 14Z");
  const markings = [
    null,
    [owlMask, owlSide, "#ffe2a6"],
    [dogMuzzle, dogSide, "#ffe1a7"],
    [foxMask, foxSide, paper],
    [raccoonMask, raccoonSide, "#413c56"],
    [rabbitMuzzle, rabbitSide, "#fff0e6"],
    [catMask, catSide, "#fff0d7"],
    [capyMuzzle, capySide, "#dfa479"],
  ];
  const whiskers = path("M-20 10l-11-2m10 6-13 2m54-5 11-2m-11 6 12 2");
  const sideWhiskers = path("M18 11l-12-2m12 6L5 17");
  const freckles = path("M-19 11h.1m2 3h.1m33-4h.1m3 3h.1");
  const sideFreckles = path("M13 10h.1m3 3h.1m2-4h.1");
  const browRest = path("M-4-8q4-3 8-1");
  const browFocus = path("M-4-8l8 2");
  const browStartle = path("M-4-9q4-5 8-2");
  const closedEye = path("M-4 0q4 3 8 0");
  const smileEye = path("M-4 1q4-5 8 0");
  const softSmile = path("M-6 0Q0 6 6 0");
  const sideSmile = path("M-9 0q5 4 9 0");
  const focusMouth = path("M-4 2q4-2 8 0");
  const grin = path("M-8-1Q1 3 8-2 7 8 0 8-6 7-8-1Z");
  const teeth = path("M-2-1h4v4q-2 2-4 0Z");
  const nose = path("M-5-1Q0-4 5-1 4 2 0 3-4 2-5-1Z");
  const capyNose = path("M-7-1Q0-4 7-1L5 3Q0 5-5 3Z");
  const beak = path("M-6-1Q0-5 6-1L2 5 0 6-3 4Z");
  const sideBeak = path("M-5-1Q-2-6 6-2L8 0 0 5Q-4 4-5-1Z");
  const noseGlint = path("M-2-1q2-1 4 0");
  const glassBridge = path("M-8 0q8-5 16 0M-25-2l-4-2m54 2 4-2");
  const glassesGlint = path("M-5-4q2-3 5-3");

  function eye(ctx, id, x, y, turn, mood, blink, far) {
    ctx.save();
    ctx.translate(x, y);
    if (far) ctx.scale(0.86, 0.92);
    const line = id === 4 || id === 6 ? "#fff0dd" : "#773f42";
    paint(
      ctx,
      mood === "caught" ? browStartle : mood === "working" ? browFocus : browRest,
      null,
      line,
      1.35,
    );
    if (mood === "happy" || blink) {
      paint(ctx, mood === "happy" ? smileEye : closedEye, null, id === 4 ? paper : ink, 1.8);
    } else {
      const tall = mood === "caught" ? 6.2 : mood === "working" ? 3.7 : 5.1;
      const pupilX = turn * 1.1 + (id === 6 ? 0.5 : 0);
      oval(ctx, 0, 0, id === 1 ? 5.6 : 4.9, tall + 0.7, "#fff7e8");
      oval(ctx, pupilX, 0.4, id === 6 ? 2.4 : 3.1, tall - 0.5, ink);
      oval(ctx, pupilX - 1, -1.2, 1.15, 1.25, "#fff9e4");
    }
    ctx.restore();
  }

  function features(ctx, id, profile, turn, mood, blink, talk) {
    // A side-facing animal has one eye and a hand-drawn muzzle on the outer contour.
    // Three-quarter views narrow the farther eye and slide both features toward the turn.
    const eyeY = id === 7 ? -7 : id === 1 ? -2 : -4;
    const eyeX = id === 7 ? 16 : id === 1 ? 11 : 12;
    const shift = profile ? 0 : turn * 5;
    if (!profile) eye(ctx, id, -eyeX + shift, eyeY, turn, mood, blink, turn > 0);
    eye(ctx, id, profile ? (id === 7 ? 6 : 15) : eyeX + shift, eyeY, turn, mood, blink, false);

    if (id === 1) {
      if (profile) {
        oval(ctx, 15, eyeY, 8.5, 9.6, null, "#78432f", 2);
        ctx.save();
        ctx.translate(15, eyeY);
        paint(ctx, glassesGlint, null, "#ffd089", 1.5);
        ctx.restore();
      } else {
        ctx.save();
        ctx.translate(shift, eyeY);
        paint(ctx, glassBridge, null, "#78432f", 1.7);
        for (let s = -1; s <= 1; s += 2) {
          oval(ctx, s * 11, 0, 8.8, 9.8, null, "#78432f", 1.9);
          ctx.save();
          ctx.translate(s * 11, 0);
          paint(ctx, glassesGlint, null, "#ffd089", 1.35);
          ctx.restore();
        }
        ctx.restore();
      }
    }
    if (id === 5 || id === 6)
      paint(ctx, profile ? sideWhiskers : whiskers, null, id === 5 ? "#9c6480" : "#725067", 1.2);
    if (id === 3 || id === 7) paint(ctx, profile ? sideFreckles : freckles, null, "#9c5f49", 1.65);
    if (id === 2 || id === 5 || id === 7) {
      if (!profile) oval(ctx, -20, 10, 4.5, 2.3, pink);
      oval(ctx, profile ? 13 : 20, profile ? 8 : 10, 4.5, 2.3, pink);
    }

    const muzzleX = profile ? (id === 1 ? 25 : id === 7 ? 29 : 30) : shift;
    const muzzleY = id === 1 ? 12 : id === 7 ? 7 : id === 3 || id === 4 ? 12 : 10;
    ctx.save();
    ctx.translate(muzzleX, muzzleY);
    ctx.save();
    ctx.translate(profile ? -3 : 0, id === 1 ? 6 : 5);
    if (mood === "happy") {
      paint(ctx, grin, ink, null);
      oval(ctx, 1, 5, 3, 1.7, pink);
    } else if (mood === "talk" || mood === "caught") {
      const height = mood === "caught" ? 4.1 : 2.3 + talk * 1.7;
      oval(ctx, 0, 2, mood === "caught" ? 3.3 : 4.5, height, ink);
      oval(ctx, 0, 3.5, 2.3, 1.15, pink);
    } else {
      paint(
        ctx,
        mood === "working" ? focusMouth : profile ? sideSmile : softSmile,
        null,
        ink,
        1.45,
      );
    }
    if (id === 5 && mood !== "caught") paint(ctx, teeth, "#fff9ed", ink, 0.85);
    ctx.restore();
    if (id === 1) paint(ctx, profile ? sideBeak : beak, "#ffc765", "#855238", 1.25);
    else
      paint(
        ctx,
        id === 7 ? capyNose : nose,
        id === 5 || id === 6 ? "#df8794" : id === 7 ? "#824c39" : ink,
        null,
      );
    paint(ctx, noseGlint, null, id === 1 || id === 5 || id === 6 ? paper : "#d7a48b", 1.05);
    ctx.restore();
  }

  function head(ctx, id, y, view, turn, tilt, flick, mood, blink, talk) {
    const [front, side] = heads[id];
    const [fur, shade, light] = palettes[id];
    const [, , earX, earY, sideEarX, sideEarY] = ears[id];
    const profile = view === "side";
    const back = view === "back";
    ctx.save();
    ctx.translate(profile ? 2 : turn * 2, y);
    ctx.rotate(tilt);
    ctx.scale(profile ? 0.94 : 1 - turn * 0.08, 1);
    if (profile) {
      ear(ctx, id, sideEarX + 8, sideEarY + 1, -1, flick * 0.65, false, id === 5);
    } else {
      ear(ctx, id, earX + turn * 2, earY, 1, flick, back, back && (id === 5 || id === 6));
      ear(
        ctx,
        id,
        -earX,
        earY + (id === 5 ? -1.8 : 0),
        -1,
        -flick * 0.8,
        back,
        !back && (id === 5 || id === 6),
      );
    }

    paint(ctx, profile ? side : front, fur);
    paint(ctx, profile ? profileShadow : headShadow, shade, null);
    paint(ctx, profile ? profileCrown : crown, null, light, 1.75);
    if (back) {
      paint(ctx, rearCombs[id], null, light, 1.28);
      paint(ctx, id === 1 ? owlNape : nape, null, id === 6 ? light : shade, 1.35);
    } else {
      const [frontMark, sideMark, color] = markings[id];
      paint(ctx, profile ? sideMark : frontMark, color, null);
      if (id === 4) paint(ctx, profile ? raccoonSideMuzzle : raccoonMuzzle, "#e9e3e9", null);
      features(ctx, id, profile, turn, mood, blink, talk);
    }
    // The dropped near ear is sewn over the skull in profiles, not behind the eye.
    if (profile && id !== 1) ear(ctx, id, sideEarX - 8, sideEarY, 1, -flick, false, id === 6);
    if (profile && id === 1) ear(ctx, id, sideEarX - 13, sideEarY, 1, -flick, false, false);
    ctx.restore();
  }

  // Below, the pivot of all tails is at the hip. Dark bands are clipped to the paper cut.
  const tails = [
    null,
    [path("M-4-6Q10-8 17 13L13 18 7 13 5 18 0 12-3 15Q-8 4-4-6Z"), path("M1 1l7 10M4-1l8 10")],
    [path("M-5-4Q6-3 12-13 17-21 19-10 21 5 8 9 1 12-6 5Z"), path("M5 4q8-2 11-11")],
    [
      path("M-7-4Q3-3 9-10 16-19 23-17 20-11 23-6 23 5 14 9 1 14-8 6Z"),
      path("M14-15l9-2q-3 6 0 11l-3-1v4l-5-3v3l-6-5Z"),
    ],
    [
      path("M-7-5Q3-5 11-12 22-18 24-7 26 4 14 10 2 14-8 6Z"),
      path(
        "M0-8l5-2q2 7 2 23l-6 1Q2 2 0-8Zm10-5 5-3q5 10 5 25l-6 3q1-14-4-25Zm10-5 6 2 3 20-5 2q1-16-4-24Z",
      ),
    ],
    [
      path("M-4-4Q-1-9 3-7 10-10 14-5L15-1Q18 5 11 8 8 11 4 8-3 10-6 3Z"),
      path("M1-3q3-2 5 0m1 5 4-1"),
    ],
    [
      path("M-8-3Q5 1 10-6 14-11 10-16 6-22 11-24 18-26 20-16 24-4 17 4 6 13-8 5Z"),
      path("M10-16q-4-6 1-8 7-2 9 8l-4-1-2 4Z"),
    ],
  ];
  const tailRim = path("M-1 5Q5 8 11 4");

  function tail(ctx, id, x, y, sway, back) {
    if (id === 7) return;
    const [shape, detail] = tails[id];
    const [fur, shade, light] = palettes[id];
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(sway);
    if (back) ctx.scale(0.88, 0.92);
    paint(ctx, shape, id === 5 ? "#ffeade" : fur);
    if (id === 1 || id === 2 || id === 5) {
      paint(ctx, detail, null, id === 5 ? shade : light, 1.35);
    } else {
      ctx.save();
      ctx.clip(shape);
      paint(ctx, detail, id === 4 ? "#49445f" : paper, null);
      ctx.restore();
      paint(ctx, tailRim, null, id === 4 ? "#bcc6d8" : light, 1.2);
    }
    ctx.restore();
  }

  const jacket = path("M-14-46Q-23-40-22-28L-19-14Q-11-9 0-12 11-9 19-14L22-28Q23-40 14-46Z");
  const sideJacket = path("M-12-45Q-22-39-20-28L-17-14Q-4-10 7-13L17-16Q22-30 15-42L9-46Z");
  const hem = path("M-20-21Q-8-16 2-18 14-17 21-22L19-14Q9-9 0-12-11-9-19-14Z");
  const sideHem = path("M-18-20Q2-15 18-22L17-16Q-1-10-17-14Z");
  const seam = path("M-18-30l2 8m32 0 2-8");
  const coatYoke = path("M-17-40q17 8 34 0");
  const cuff = path("M-5 1Q0 4 5 1L5 6Q0 9-5 6Z");
  const sleeve = path("M-4-12Q2-16 5-9L6 6Q1 10-5 6L-6-4Q-7-9-4-12Z");
  const wing = path("M-4-15Q4-17 6-6L6 6 2 13-1 10-3 13Q-9 7-7-6Z");
  const wingLines = path("M-3-8q-3 7 1 11m3-7v7");
  const paws = path("M-5 5Q1 2 6 6 9 14 2 16-5 17-7 11Z");
  const knuckles = path("M-2 11v2m4-2v2");
  const pants = path("M-7-16Q-3-19 6-16L6-6Q2-2-7-6Z");
  const shoe = path("M-7-8Q1-10 6-7 13-5 11 0 5 4-6 2-11 1-7-8Z");
  const sole = path("M-8-1Q0 2 11-1");
  const laces = path("M0-5l4 1m-6 1 4 1");
  const heel = path("M-5-7l6-1v6l-6-1Z");

  function foot(ctx, x, y, lean, shoeColor, trouser, back) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(lean);
    paint(ctx, pants, trouser, ink, 1.85);
    paint(ctx, shoe, shoeColor, ink, 2);
    paint(ctx, sole, null, "#e9ccb3", 1.35);
    if (back) paint(ctx, heel, "#d3a3a0", null);
    else paint(ctx, laces, null, paper, 1.2);
    ctx.restore();
  }

  function arm(ctx, id, x, y, angle, near) {
    const [fur, shade, light, coat, fold, trim] = palettes[id];
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    if (id === 1) {
      paint(ctx, wing, near ? shade : "#81473e", ink, 1.85);
      paint(ctx, wingLines, null, light, 1.35);
    } else {
      paint(ctx, paws, near ? (id === 6 ? "#ecdecc" : fur) : shade, ink, 1.75);
      paint(ctx, sleeve, near ? coat : fold, ink, 1.9);
      paint(ctx, cuff, trim, ink, 1.15);
      paint(ctx, knuckles, null, shade, 1.05);
    }
    ctx.restore();
  }

  const owlShirt = path("M-11-42l11 5 12-5-4 19H-8Z");
  const owlLapel = path("M-16-44l12 16-9-2-5-9m34-5L4-28l9-2 5-9");
  const bowtie = path("M-2-29l-7 3v-9l7 3h4l7-3v9l-7-3Z");
  const owlPocket = path("M10-26l7-2v6l-6 2Z");
  const dogStripe = path("M-21-27Q0-23 21-27L20-23Q0-19-20-23Z");
  const dogV = path("M-14-42L0-30l14-12 2 3L0-26-16-39Z");
  const dogTag = path("M-4-29l4-4 4 4-4 5Z");
  const foxScarf = path("M-21-42Q-1-34 20-43L19-34Q10-30 1-31L-5-22-14-24-10-32-20-34Z");
  const foxScarfBack = path("M-18-43Q1-38 18-44L19-35 8-32 12-22 3-20-2-32-18-34Z");
  const scarfStitch = path("M-17-38Q0-31 16-38m-26 12 4 1");
  const hoodie = path("M-18-42Q-8-41 0-33 8-41 18-42L15-33 5-30 0-32-5-30-15-33Z");
  const hoodieBack = path("M-16-42Q-14-31 0-28 14-31 16-42Z");
  const hoodieDraws = path("M-4-32l-1 9m9-9 1 9");
  const satchelStrap = path("M-18-40l4-2 28 22-4 3Z");
  const satchel = path("M9-23Q18-27 26-23L27-12Q18-7 10-11Z");
  const satchelFlap = path("M9-23Q18-27 26-23L26-18Q18-14 10-17Z");
  const overalls = path("M-18-41l6-2 4 16H8l4-16 6 2-4 14 1 12Q0-10-15-15l1-12Z");
  const overallBack = path("M-16-42L1-35l15-7 2 6L7-29l8 12Q1-10-15-16l8-13-11-7Z");
  const overallPocket = path("M-6-23h12v6q-6 5-12 0Z");
  const catCollar = path("M-15-42 0-36l15-6-5 12L0-35l-10 5Z");
  const tie = path("M-3-34h6l2 11-5 5-5-5Z");
  const catPocket = path("M10-27h7v7l-4 2-3-2Z");
  const capyCollar = path("M-16-43Q0-33 16-43v7l-7 5-9-3-9 3-7-5Z");
  const capyVest = path("M-15-35Q0-25 15-35l1 16Q0-14-16-19Z");
  const capyRib = path("M-12-23q12 4 24 0m-24 3q12 4 24 0");
  const pencil = path("M-2 4v-7L0-7l2 4v7Z");
  const backPatch = path("M-5-26h10v6l-5 4-5-4Z");
  const sideSatchelStrap = path("M-8-39l4-2 12 19-4 2Z");
  const sideTie = path("M10-36l4-1 4 12-5 4-4-4Z");
  const sideSeam = path("M-8-31l2 11");

  function wardrobe(ctx, id, view) {
    const [, , , coat, fold, trim] = palettes[id];
    const back = view === "back";
    const side = view === "side";
    paint(ctx, side ? sideJacket : jacket, coat);
    paint(ctx, side ? sideHem : hem, fold, null);
    paint(ctx, side ? sideSeam : seam, null, trim, 1.15);
    if (side) {
      // Keep trims turned with the torso rather than presenting a flattened front.
      ctx.save();
      ctx.scale(0.84, 1);
      ctx.translate(1.5, 0);
    }
    if (id === 1) {
      if (back) {
        paint(ctx, coatYoke, null, "#8bc8a9", 1.65);
        paint(ctx, backPatch, "#c38d62", ink, 1.2);
      } else {
        paint(ctx, owlShirt, "#f3d7ab", null);
        paint(ctx, owlLapel, null, "#acd6b2", 1.4);
        paint(ctx, bowtie, trim, ink, 1.25);
        oval(ctx, 0, -30, 2.4, 2.2, "#ffd89a", ink, 1);
        paint(ctx, owlPocket, fold, ink, 1.1);
      }
    } else if (id === 2) {
      paint(ctx, dogStripe, trim, null);
      if (back) {
        paint(ctx, coatYoke, null, paper, 1.4);
        paint(ctx, backPatch, "#dca258", ink, 1.2);
      } else {
        paint(ctx, dogV, paper, null);
        paint(ctx, dogTag, "#ffc56a", ink, 1.2);
      }
    } else if (id === 3) {
      paint(ctx, back ? foxScarfBack : foxScarf, trim, ink, 1.55);
      if (!back) paint(ctx, scarfStitch, null, "#fff0be", 1.2);
      oval(ctx, side ? 10 : 8, -22, 1.75, 1.65, "#e6c19b");
    } else if (id === 4) {
      paint(ctx, back ? hoodieBack : hoodie, "#9291ca", ink, 1.4);
      if (!back) paint(ctx, hoodieDraws, null, "#efe0d3", 1.3);
      if (back) ctx.scale(-1, 1);
      paint(ctx, side ? sideSatchelStrap : satchelStrap, "#b87755", ink, 1.25);
      paint(ctx, satchel, "#b87755", ink, 1.6);
      paint(ctx, satchelFlap, trim, ink, 1.2);
      oval(ctx, 18, -18, 1.7, 1.7, "#ffecad", ink, 0.9);
    } else if (id === 5) {
      paint(ctx, back ? overallBack : overalls, "#714c88", ink, 1.4);
      if (!back) {
        paint(ctx, overallPocket, "#b387cb", ink, 1.1);
        oval(ctx, -10, -29, 2.1, 2.1, trim, ink, 1.05);
        oval(ctx, 10, -29, 2.1, 2.1, trim, ink, 1.05);
      } else paint(ctx, backPatch, "#b387cb", ink, 1);
    } else if (id === 6) {
      paint(ctx, back ? coatYoke : catCollar, back ? null : "#adcfcd", ink, 1.3);
      if (!back) {
        paint(ctx, side ? sideTie : tie, trim, ink, 1.15);
        if (!side) {
          ctx.save();
          ctx.translate(14, -27);
          ctx.rotate(0.2);
          paint(ctx, pencil, "#f5c667", ink, 1);
          ctx.restore();
          paint(ctx, catPocket, fold, ink, 1.1);
        }
      }
    } else {
      paint(ctx, capyVest, "#64a796", ink, 1.25);
      paint(ctx, capyRib, null, "#b3cfaa", 1.1);
      if (back) paint(ctx, coatYoke, null, "#d2e4bf", 1.35);
      else {
        paint(ctx, capyCollar, "#274850", ink, 1.15);
        paint(ctx, dogTag, trim, ink, 1.18);
      }
    }
    if (side) ctx.restore();
  }

  function draw(ctx, actor, timeSeconds = 0) {
    const { id, x, y, dx, dy, walking, walk, mood = "idle" } = actor;
    const [width, cycle, lift] = build[id];
    const [, , , , fold, , boot] = palettes[id];
    const side = Math.abs(dx) > Math.abs(dy) * 1.25;
    const back = !side && dy < 0;
    const view = side ? "side" : back ? "back" : "front";
    const turn = side ? 1 : dx ? Math.min(0.75, Math.abs(dx) * 0.8) : 0;
    const phase = walking ? (walk * TAU) / cycle : 0;
    const stride = walking ? Math.sin(phase) : 0;
    const breath = timeSeconds ? Math.sin(timeSeconds * 2.4 + id) : 0;
    const blink = timeSeconds > 0 && (timeSeconds + id * 0.67) % 4.7 > 4.57;
    const talk = timeSeconds ? Math.abs(Math.sin(timeSeconds * 12)) : 0.5;
    const bob = walking ? -lift * stride * stride : breath * 0.8;
    const flick =
      (walking ? Math.cos(phase) * 0.11 : breath * 0.04) + (mood === "caught" ? 0.07 : 0);

    ctx.save();
    ctx.translate(x, y);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    oval(ctx, 2, 0, 26, 7.5, "#24354531");
    oval(ctx, 0, -0.5, 19 - Math.abs(stride) * 3, 4.6, "#24354546");
    ctx.scale(dx < 0 ? -1 : 1, 1);

    const tailX = back ? 8 : side ? -16 : 16;
    const sway = flick * 2.1 + (back ? 0.32 : -0.14);
    if (!back) {
      ctx.save();
      ctx.scale(side ? -1 : 1, 1);
      tail(ctx, id, Math.abs(tailX), -27 + bob, sway, false);
      ctx.restore();
    }
    const paceX = side ? 8 : 2 + turn * 3;
    const stepY = side ? 2 : 4.5;
    const span = (side ? 7 : 10) * width;
    const farStep = stride * (back ? -1 : 1);
    const plant = walking ? Math.cos(phase) : 0;
    const farY = -3 + stepY * farStep - Math.max(0, plant) * 5;
    const nearY = -3 - stepY * farStep - Math.max(0, -plant) * 5;
    if (farY > nearY) {
      foot(ctx, span - stride * paceX, nearY, stride * 0.16, boot, fold, back);
      foot(ctx, -span + stride * paceX, farY, -stride * 0.16, boot, fold, back);
    } else {
      foot(ctx, -span + stride * paceX, farY, -stride * 0.16, boot, fold, back);
      foot(ctx, span - stride * paceX, nearY, stride * 0.16, boot, fold, back);
    }

    ctx.translate(0, bob);
    const gesturing = !walking && (mood === "working" || mood === "talk");
    const armY = mood === "caught" ? -37 : -30;
    const gesture = gesturing ? 0.58 + breath * 0.18 : 0;
    ctx.save();
    ctx.scale(width, 1);
    arm(ctx, id, side ? 15 : -22, armY, -stride * 0.39 + (mood === "caught" ? -0.7 : 0.18), false);
    wardrobe(ctx, id, view);
    if (back) tail(ctx, id, tailX, -24, sway, true);
    arm(
      ctx,
      id,
      side ? -11 : 22,
      armY,
      stride * 0.39 + (mood === "caught" ? 0.78 : gesture - 0.18),
      true,
    );
    ctx.restore();
    const looking = mood === "watching";
    const considering = mood === "thinking";
    const tilt = looking ? 0.12 : considering ? -0.12
      : mood === "working" ? 0.075 : mood === "caught" ? -0.065 : stride * 0.032;
    if (considering) {
      for (let index = 0; index < 3; index++) {
        const size = 2.4 + index * 0.75;
        oval(ctx, 28 + index * 6, -69 - index * 7, size, size, paper, ink, 1.4);
      }
    }
    head(
      ctx,
      id,
      heads[id][2] + (looking ? -3 : mood === "working" ? 1.7 : 0),
      view,
      turn,
      tilt,
      flick,
      mood,
      blink,
      talk,
    );
    ctx.restore();
  }

  function face(ctx, id, x, y, size, expression = "idle") {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(size / 86, size / 86);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.clip(portraitCut);
    // Drop the long-eared sitter a little so the face, not the ear tips, reads at small sizes.
    const longMuzzle = heads[id][3];
    const center = id === 5 ? 2 : longMuzzle ? -9 : -6;
    const coatY = center + 59;
    ctx.save();
    ctx.translate(0, coatY);
    ctx.scale(build[id][0], 1);
    arm(ctx, id, -22, -27, 0.18, false);
    wardrobe(ctx, id, "front");
    arm(ctx, id, 22, -27, -0.18, true);
    ctx.restore();
    head(
      ctx,
      id,
      center,
      "front",
      0,
      expression === "working" ? 0.07 : expression === "caught" ? -0.08 : 0,
      0,
      expression,
      false,
      0.65,
    );
    ctx.restore();
  }

  return { draw, face };
})();
