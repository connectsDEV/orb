// World coordinates are shared with the host; no match or seat state lives here.
export const width = 1200,
  height = 780,
  corridor = 82;
export const rooms = [
  { id: 'array', name: 'Array', x: 220, y: 155, w: 226, h: 166, tone: '#44c6ec' },
  { id: 'helm', name: 'Helm', x: 600, y: 155, w: 298, h: 192, tone: '#ffb454' },
  { id: 'garden', name: 'Hydro', x: 980, y: 155, w: 216, h: 178, tone: '#7fd494' },
  { id: 'drive', name: 'Drive', x: 220, y: 390, w: 292, h: 206, tone: '#f58455' },
  { id: 'hub', name: 'Atrium', x: 600, y: 390, w: 340, h: 202, tone: '#ffd27a' },
  { id: 'lab', name: 'Lab', x: 980, y: 390, w: 242, h: 194, tone: '#7bd7cc' },
  { id: 'dock', name: 'Airlock', x: 220, y: 625, w: 222, h: 172, tone: '#d69bfa' },
  { id: 'cargo', name: 'Cargo', x: 600, y: 625, w: 296, h: 182, tone: '#f2b555' },
  { id: 'coil', name: 'Reactor', x: 980, y: 625, w: 260, h: 168, tone: '#60a9ff' },
];
export const links = [
  [0, 1],
  [0, 3],
  [1, 2],
  [1, 4],
  [2, 5],
  [3, 4],
  [3, 6],
  [4, 5],
  [4, 7],
  [5, 8],
  [6, 7],
  [7, 8],
];
export const button = { x: 600, y: 390 };
export const starts = [
  { x: 535, y: 365 },
  { x: 660, y: 365 },
  { x: 546, y: 435 },
  { x: 659, y: 435 },
];
export const stations = [
  ['Tune receiver', 0, 40, 18],
  ['Align beacon', 1, -62, 26],
  ['Mist seedlings', 2, -40, 16],
  ['Prime engines', 3, 56, 15],
  ['Scan samples', 5, -36, 13],
  ['Check pressure', 6, 48, 13],
  ['Seal crates', 7, -36, 20],
  ['Cool coils', 8, -50, 14],
].map(([label, index, dx, dy], id) => {
  const { name: room, x, y } = rooms[index];
  return { id, label, room, x: x + dx, y: y + dy };
});
