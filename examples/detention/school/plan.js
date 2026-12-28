// Clockwise from the art table. All rects are floor footprints in world pixels.
globalThis.Campus = (() => {
  const w = 1776,
    h = 1296;
  const rooms = [
    { id: "art", name: "Art room", x: 30, y: 50, w: 558, h: 400, color: "#ec987d" },
    { id: "lab", name: "Science lab", x: 608, y: 50, w: 560, h: 400, color: "#62c4be" },
    { id: "garden", name: "Greenhouse", x: 1188, y: 50, w: 558, h: 400, color: "#95cc77" },
    { id: "library", name: "Library", x: 30, y: 812, w: 848, h: 444, color: "#f2bd52" },
    { id: "music", name: "Music room", x: 898, y: 812, w: 848, h: 444, color: "#b4a0ec" },
    { id: "hall", name: "Assembly hall", x: 30, y: 470, w: 1716, h: 322, color: "#65add1" },
  ];
  const hall = rooms.at(-1);
  const doors = [
    { x: 309, y: 460, dir: -1, width: 178 },
    { x: 888, y: 460, dir: -1, width: 180 },
    { x: 1467, y: 460, dir: -1, width: 178 },
    { x: 450, y: 802, dir: 1, width: 196 },
    { x: 1326, y: 802, dir: 1, width: 196 },
  ];
  function partitions(direction) {
    const openings = doors.filter((d) => d.dir === direction);
    const y = openings[0].y - 10;
    let left = hall.x;
    const parts = [];
    for (const door of openings) {
      parts.push([left, y, door.x - door.width / 2 - left, 20]);
      left = door.x + door.width / 2;
    }
    parts.push([left, y, hall.x + hall.w - left, 20]);
    return parts;
  }
  const walls = [
    [10, 30, 1756, 20],
    [10, 1256, 1756, 20],
    [10, 50, 20, 1206],
    [1746, 50, 20, 1206],
    [588, 50, 20, 400],
    [1168, 50, 20, 400],
    [878, 812, 20, 444],
    ...partitions(-1),
    ...partitions(1),
  ].map(([x, y, w, h]) => ({ kind: "wall", x, y, w, h }));
  const stations = [
    ["palette", "Mix the paint", "Palette", "art", 135, 216, "paint"],
    ["flask", "Fill the flasks", "Flasks", "lab", 889, 191, "science"],
    ["sprouts", "Water the sprouts", "Sprouts", "garden", 1614, 221, "plants"],
    ["shelf", "Sort the books", "Book cart", "library", 196, 1052, "books"],
    ["chimes", "Play the chimes", "Chimes", "music", 1540, 1044, "music"],
    ["bell", "Call the class", "Meeting bell", "hall", 887, 636, "bell"],
  ].map(([id, name, label, room, x, y, kind], index) => ({
    id,
    name,
    label,
    room,
    x,
    y,
    kind,
    index,
  }));
  const props = stations.map((s) => {
    const wide = s.kind === "bell" ? 94 : 142;
    return { kind: s.kind, station: s.id, x: s.x - wide / 2, y: s.y - 103, w: wide, h: 61 };
  });
  for (const [kind, x, y, pw, ph] of [
    ["easel", 419, 123, 81, 48],
    ["desk", 237, 255, 118, 55],
    ["paintShelf", 49, 360, 105, 52],
    ["stool", 443, 324, 40, 32],
    ["labBench", 636, 260, 129, 62],
    ["labBench", 1018, 256, 122, 62],
    ["cabinet", 639, 95, 98, 42],
    ["globe", 1060, 114, 68, 51],
    ["planter", 1234, 128, 159, 56],
    ["tree", 1649, 340, 62, 57],
    ["planter", 1360, 275, 148, 55],
    ["tree", 1232, 340, 59, 50],
    ["lockers", 52, 497, 141, 45],
    ["lockers", 1583, 496, 140, 45],
    ["trophy", 47, 704, 117, 56],
    ["bench", 548, 701, 143, 46],
    ["bench", 1060, 701, 143, 46],
    ["tree", 1669, 701, 50, 44],
    ["bookshelf", 61, 856, 220, 45],
    ["readingDesk", 377, 1006, 149, 70],
    ["bookshelf", 657, 873, 162, 46],
    ["sofa", 652, 1157, 168, 64],
    ["globe", 117, 1152, 69, 54],
    ["piano", 949, 890, 164, 79],
    ["drums", 1057, 1136, 114, 76],
    ["bench", 1268, 1029, 129, 46],
    ["cabinet", 1577, 1158, 138, 46],
    ["guitar", 1624, 864, 53, 48],
  ])
    props.push({ kind, x, y, w: pw, h: ph });
  const seats = [
    null,
    ...[
      ["Rue", "Owl", "#67d0bc"],
      ["Bo", "Retriever", "#ffc349"],
      ["Kit", "Fox", "#ee7359"],
      ["You", "Raccoon", "#68b4fa"],
      ["Jo", "Rabbit", "#dda9eb"],
      ["Dev", "Cat", "#74c477"],
      ["Paz", "Capybara", "#ff9db8"],
    ].map(([name, species, color]) => ({ name, species, color })),
  ];
  const spawn = [
    null,
    [643, 595],
    [727, 511],
    [1011, 533],
    [887, 693],
    [1100, 617],
    [730, 682],
    [1001, 702],
  ].map((p) => p && { x: p[0], y: p[1] });
  function roomAt(x, y) {
    return rooms.find((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) ?? hall;
  }
  const you = 4;
  function clock(n) {
    return `${Math.floor(n / 60)}:${String(Math.floor(n % 60)).padStart(2, "0")}`;
  }
  return { w, h, rooms, props, doors, walls, stations, seats, spawn, roomAt, you, clock };
})();
