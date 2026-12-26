import { width, height, rooms, links, stations, button, starts, corridor } from './deck.mjs';

const cream = '#fff0d2';
const mono = 'ui-monospace, Consolas, monospace';
const sans = 'system-ui, sans-serif';
const crew = [
  {id:'pilot', name:'Pilot', color:'#ffc458'},
  {id:'beacon', name:'Beacon', color:'#47dfc5'},
  {id:'moth', name:'Moth', color:'#b59afe'},
  {id:'tess', name:'Tess', color:'#ff786d'},
];

// Each rig has its own silhouette and interior construction. Parts are shared by
// the portrait and the moving sprite so they remain recognizable at either size.
const rigs = {
  pilot: [
    ['M12 40 31 22 91 22 114 45 106 58 22 58Z', '#293747'],
    ['M9 33 27 25 32 60 18 69 9 56Z M119 33 101 25 96 60 110 69 119 56Z', 'accent'],
    ['M13 48H24L27 57 20 62 13 55Z M115 48H104L101 57 108 62 115 55Z', '#524132'],
    ['M30 37 41 19 78 17 98 36 94 57 82 67 46 66 32 54Z', 'accent'],
    ['M41 20 78 18 96 35 80 30 49 31 32 40Z', '#ffedc4', 'none'],
    ['M37 45 49 37H79L91 45 84 56H44Z', '#101b2c'],
    ['M45 46H78L83 49 78 52H49Z', 'accent', 'none'],
    ['M51 66H78L73 74H56Z', '#293747'],
    ['M57 69H71L68 73H60Z', '#ffedc4', 'none'],
  ],
  beacon: [
    ['M61 6H69L74 21 93 20 102 12 113 23 100 38 103 53 116 59 113 70 92 65 76 75 72 87H57L52 75 34 66 14 71 11 59 24 52 28 37 15 23 25 12 37 22 54 21Z', '#273c49'],
    ['M21 22 26 17 37 26 31 32Z M96 29 103 18 109 23 101 33Z M103 58 112 61 111 66 101 63Z M17 61 26 57 29 63 18 66Z', 'accent'],
    ['M64 14 87 23 98 44 86 66 64 77 41 67 30 44 42 23Z', 'accent'],
    ['M42 24 64 16 87 24 81 34 46 36Z', '#c7ffed', 'none'],
    ['M64 28 82 35 88 47 79 59 63 66 47 58 40 46 47 34Z', '#102937'],
    ['M64 34 68 45 80 48 68 52 64 61 60 52 49 48 60 44Z', 'accent', 'none'],
    ['M64 43 69 48 64 53 59 48Z', '#ecfff5', 'none'],
  ],
  moth: [
    ['M8 18 35 24 57 40 71 40 93 24 120 18 114 39 97 67 77 59 64 81 50 59 30 67 13 39Z', '#263144'],
    ['M9 17 34 21 52 38 45 56 30 61 13 37Z M119 17 94 21 76 38 83 56 98 61 115 37Z', 'accent'],
    ['M15 23 32 26 46 39 41 52 31 56 18 37Z M113 23 96 26 82 39 87 52 97 56 110 37Z', '#343053'],
    ['M20 26 37 51 M26 27 42 45 M108 26 91 51 M102 27 86 45 M18 34 38 32 M22 42 44 40 M110 34 90 32 M106 42 84 40', 'none', '#9186bc'],
    ['M51 35 64 24 77 35 80 54 71 71 64 77 57 71 48 54Z', 'accent'],
    ['M54 46 64 39 74 46 70 55 64 59 58 55Z', '#151f33'],
    ['M59 48 64 45 69 48 64 54Z', '#f2e3ff', 'none'],
    ['M58 30 52 18 46 15 M70 30 77 18 83 15', 'none', '#e8d7ff'],
  ],
  tess: [
    ['M49 27 26 30 13 45 22 66 31 66 26 50 43 47Z M79 27 102 30 115 45 106 66 97 66 102 50 85 47Z', '#374454'],
    ['M25 29 13 43 23 48 36 37Z M103 29 115 43 105 48 92 37Z M18 56 23 66 32 67 30 60Z M110 56 105 66 96 67 98 60Z', 'accent'],
    ['M49 22 74 19 90 35 92 52 78 67 51 67 37 53 37 37Z', 'accent'],
    ['M51 24 73 21 83 31 45 33Z', '#ffdacf', 'none'],
    ['M50 37 79 35 84 46 78 55 51 56 45 48Z', '#282632'],
    ['M52 45 58 41 62 47 57 51Z M65 47 70 40 77 43 77 50 70 52Z', '#ffe8cf', 'none'],
    ['M56 65H72L74 76 64 84 54 76Z', '#384653'],
    ['M58 74H70L64 80Z', 'accent', 'none'],
  ],
};

function rigFor(id) {
  return Object.hasOwn(rigs, id) ? rigs[id] : rigs.pilot;
}

function accentFor(id, color) {
  return /^#[\da-f]{6}$/i.test(color) ? color : (crew.find(seat => seat.id === id)?.color ?? crew[0].color);
}

export function portrait(id, color) {
  const accent = accentFor(id, color);
  const parts = rigFor(id).map(([d, fill, stroke = '#0b1420']) =>
    `<path d="${d}" fill="${fill === 'accent' ? accent : fill}" stroke="${stroke}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 104" aria-hidden="true">
    <path d="M11 9H112L122 19V82L111 95H16L6 85V19Z" fill="#122133" stroke="${accent}" stroke-opacity=".42"/>
    <path d="M10 57H118M64 11V90M15 28H112M15 74H113" fill="none" stroke="${accent}" stroke-opacity=".16"/>
    <ellipse cx="64" cy="49" rx="44" ry="31" fill="none" stroke="${accent}" stroke-opacity=".3" stroke-dasharray="2 5"/>
    <ellipse cx="64" cy="88" rx="28" ry="4" fill="#091424"/>
    <path d="M13 15h15m-15 3h7m88 70h7m-2-3v6" fill="none" stroke="${accent}"/>
    <g transform="translate(5 8) scale(.92)" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${parts}</g>
  </svg>`;
}

const boxOf = ({x,y,w,h}) => ({l:x-w/2, t:y-h/2, r:x+w/2, b:y+h/2});
const roomBoxes = rooms.map(boxOf);
const hallBoxes = links.map(([i,j]) => {
  const a = rooms[i], b = rooms[j];
  if (a.y === b.y) {
    const [left, right] = a.x < b.x ? [i,j] : [j,i];
    return {l:roomBoxes[left].r,t:a.y-corridor/2,r:roomBoxes[right].l,b:a.y+corridor/2,horizontal:true};
  }
  const [top, bottom] = a.y < b.y ? [i,j] : [j,i];
  return {l:a.x-corridor/2,t:roomBoxes[top].b,r:a.x+corridor/2,b:roomBoxes[bottom].t,horizontal:false};
});

// Trace the outside edges of the joined walkable footprint. No wall is drawn
// across a room connection, even where the adjacent rooms have different widths.
function footprint() {
  const boxes = [...roomBoxes, ...hallBoxes];
  const xs = [...new Set(boxes.flatMap(({l,r}) => [l,r]))].sort((a,b) => a-b);
  const ys = [...new Set(boxes.flatMap(({t,b}) => [t,b]))].sort((a,b) => a-b);
  const cells = ys.slice(0,-1).map((y,j) => xs.slice(0,-1).map((x,i) =>
    boxes.some(({l,t,r,b}) => l <= x && t <= y && r >= xs[i+1] && b >= ys[j+1])));
  const edges = [[], [], [], []];
  const shape = new Path2D();
  for (const {l,t,r,b} of boxes) shape.rect(l,t,r-l,b-t);
  for (let j=0;j<cells.length;j++) for (let i=0;i<cells[j].length;i++) {
    if (!cells[j][i]) continue;
    const x = xs[i], xx = xs[i+1], y = ys[j], yy = ys[j+1];
    if (!cells[j-1]?.[i]) edges[0].push([x,y,xx,y]);
    if (!cells[j][i+1])   edges[1].push([xx,y,xx,yy]);
    if (!cells[j+1]?.[i]) edges[2].push([x,yy,xx,yy]);
    if (!cells[j][i-1])   edges[3].push([x,y,x,yy]);
  }
  return {shape, edges};
}

function polygon(g, xy, fill, stroke, lineWidth = 1) {
  g.beginPath();
  g.moveTo(xy[0], xy[1]);
  for (let i=2;i<xy.length;i+=2) g.lineTo(xy[i], xy[i+1]);
  g.closePath();
  g.fillStyle = fill;
  g.fill();
  if (stroke) { g.strokeStyle = stroke; g.lineWidth = lineWidth; g.stroke(); }
}

function line(g, x,y,xx,yy, color, weight = 1) {
  g.beginPath(); g.moveTo(x,y); g.lineTo(xx,yy);
  g.strokeStyle = color; g.lineWidth = weight; g.stroke();
}

function circle(g, x,y,r, fill, stroke, weight = 1) {
  g.beginPath(); g.arc(x,y,r,0,Math.PI*2);
  if (fill) { g.fillStyle = fill; g.fill(); }
  if (stroke) { g.strokeStyle = stroke; g.lineWidth = weight; g.stroke(); }
}

function rect(g, x,y,w,h, fill) {
  g.fillStyle = fill; g.fillRect(x,y,w,h);
}

function capsule(g, x,y,w,h,r, fill, stroke) {
  g.beginPath(); g.roundRect(x,y,w,h,r);
  g.fillStyle = fill; g.fill();
  if (stroke) { g.strokeStyle = stroke; g.lineWidth = 1; g.stroke(); }
}

function text(g, value, x,y, size, color, {family=mono, weight=600, align='left'} = {}) {
  g.font = `${weight} ${size}px ${family}`;
  g.textAlign = align; g.textBaseline = 'middle';
  g.fillStyle = color; g.fillText(value,x,y);
}

function glow(g, x,y,r, color, alpha) {
  const halo = g.createRadialGradient(x,y,0,x,y,r);
  halo.addColorStop(0, `${color}${alpha}`); halo.addColorStop(1, `${color}00`);
  rect(g,x-r,y-r,r*2,r*2,halo);
}

const glints = [
  [49,320,2.7,0.6],[803,45,2.1,1.9],[395,702,2.3,2.8],
  [774,91,1.6,4.1],[1137,488,1.8,3.1],[30,672,2.8,0.8],
];

function starGlints(g, now) {
  for (const [x,y,r,phase] of glints) {
    const beat = now*0.00071+phase;
    const drift = Math.sin(beat*0.27)*4;
    g.globalAlpha = 0.23+0.18*Math.sin(beat);
    line(g,x+drift-r,y,x+drift+r,y,'#d5e8ff');
    line(g,x+drift,y-r,x+drift,y+r,'#d5e8ff');
  }
  g.globalAlpha = 1;
}

function starField(g) {
  rect(g,0,0,width,height,'#070e1c');
  glow(g,245,267,425,'#29628b','38'); glow(g,1087,625,403,'#3e326e','54');
  glow(g,717,0,450,'#355a6d','24');
  let seed = 5293;
  const rng = () => { seed = (Math.imul(seed,1664525)+1013904223) >>> 0; return seed/4294967296; };
  const starColors = ['#83a7cf','#bed2ed','#f1d4a6','#5f7da4'];
  for (let i=0;i<470;i++) {
    const x = rng()*width, y = rng()*height, fade = rng(), size = rng();
    g.globalAlpha = 0.12 + fade*0.55;
    rect(g,x,y,0.65+size*1.3,0.65+size*1.25,starColors[i%4]);
  }
  g.globalAlpha = 1;
  for (const [x,y] of [[43,181],[1172,332],[475,76],[782,721],[143,737],[1140,124],[367,725]]) {
    glow(g,x,y,10,'#97c7fa','68');
    line(g,x-6,y,x+6,y,'#91b5d78c'); line(g,x,y-6,x,y+6,'#91b5d780');
    rect(g,x-0.8,y-0.8,1.6,1.6,'#d5e8fa');
  }
  // Survey marks and a pale limb from the distant salvage site's moon.
  g.save(); g.translate(width+32,626); g.rotate(-0.32); g.scale(0.58,1);
  circle(g,0,0,186,null,'#7b83ab2a',1.4);
  circle(g,0,0,177,null,'#8cb2c219',1);
  circle(g,0,0,161,'#6d90b30d','#7798b522',1);
  g.restore();
  line(g,42,49,109,49,'#56758878'); line(g,109,49,117,41,'#56758878');
  line(g,1050,40,1159,40,'#56758878'); line(g,1159,40,1159,55,'#56758878');
  text(g,'PRESSURIZED SPINE  /  INTERNAL PLAN',42,749,11,'#94a6bf');
  text(g,'NOMINAL GRAVITY  /  0.78 G',1159,749,11,'#94a6bf',{align:'right'});
  for (let i=0;i<18;i++) rect(g,42+i*4,761,i%3 ? 1 : 2,i%3 ? 4 : 7,'#99adc87d');
}

function hull(g, shape, edges) {
  g.lineJoin = 'round';
  g.save(); g.translate(5,15);
  g.shadowColor = '#000b'; g.shadowBlur = 25; g.shadowOffsetY = 8;
  g.fillStyle = '#0a111e'; g.fill(shape); g.shadowBlur = 0; g.shadowOffsetY = 0;
  g.strokeStyle = '#192b40'; g.lineWidth = 18; g.stroke(shape);
  g.strokeStyle = '#426078'; g.lineWidth = 1; g.stroke(shape);
  g.restore();
  for (const [index, segments] of edges.entries()) {
    for (const [x,y,xx,yy] of segments) {
      polygon(g,[x,y,xx,yy,xx+5,yy+15,x+5,y+15],['#35495c','#26394f','#202f43','#334858'][index]);
      line(g,x+5,y+15,xx+5,yy+15,'#49627a',1.3);
      if (index === 2) for (let k=x+9;k<xx-6;k+=15) {
        line(g,k,y+5,k+3,y+12,'#111e30',2);
      }
    }
  }
  g.fillStyle = '#243347'; g.fill(shape);
}

function hall(g, {l,t,r,b,horizontal}) {
  g.save();
  if (horizontal) g.translate(l,t);
  else {g.translate(r,t); g.rotate(Math.PI/2);}
  const span = horizontal ? r-l : b-t;
  const metal = g.createLinearGradient(0,0,0,corridor);
  metal.addColorStop(0,'#202e40'); metal.addColorStop(0.42,'#3b4f60'); metal.addColorStop(1,'#1b293a');
  rect(g,0,0,span,corridor,metal);
  for (const y of [8,corridor-14]) {
    rect(g,0,y,span,6,'#111f30'); line(g,0,y+1,span,y+1,'#63808f');
    for (let x=5;x<span-2;x+=17) rect(g,x,y+2,6,2,'#7a9daf');
  }
  for (let x=8;x<span;x+=15) {
    line(g,x,22,x,corridor-22,'#182a3c');
    line(g,x+1,22,x+1,corridor-22,'#52677a95');
  }
  line(g,1,corridor/2,span-1,corridor/2,'#84979d59',1.4);
  for (const x of [2,span-4]) {
    rect(g,x,15,2,corridor-30,'#91b6b2');
    for (let y=20;y<corridor-17;y+=8) rect(g,x-1,y,4,3,'#e9ae61');
  }
  g.restore();
}

function panels(g, {x,y,tone}, {l,t,r,b}) {
  const floor = g.createLinearGradient(l,t,r,b);
  floor.addColorStop(0,'#4c6070'); floor.addColorStop(0.42,'#35495c'); floor.addColorStop(1,'#23354b');
  rect(g,l,t,r-l,b-t,floor);
  rect(g,l+10,t+10,r-l-20,b-t-20,'#172637');
  for (let yy=t+12;yy<b-10;yy+=33) for (let xx=l+12;xx<r-10;xx+=48) {
    const w = Math.min(46,r-10-xx), h = Math.min(31,b-10-yy);
    rect(g,xx,yy,w,h,'#435568');
    rect(g,xx+1,yy+1,w-2,h-2,'#314457');
    if (w>12 && h>12) rect(g,xx+4,yy+h-5,2,2,'#667d8c');
  }
  glow(g,x-35,y-31,130,tone,'2c');
  rect(g,l+7,t+6,r-l-14,2,'#83989f71');
  rect(g,l+7,b-7,r-l-14,3,'#18283b');
  for (const xx of [l+7,r-7]) for (const yy of [t+7,b-7]) circle(g,xx,yy,2.2,'#172637','#7d919e');
  // Wear and inlaid grip strips break up otherwise uniform floor tiles.
  for (let i=0;i<9;i++) {
    const xx = l+15+i*14;
    line(g,xx,b-17,xx+7,b-24, i%2 ? '#7786904d' : `${tone}55`,2);
  }
}

function pipe(g, points, color) {
  g.save(); g.lineCap = 'round'; g.lineJoin = 'round';
  g.beginPath(); g.moveTo(...points[0]);
  for (let i=1;i<points.length;i++) g.lineTo(...points[i]);
  g.strokeStyle = '#102133'; g.lineWidth = 10; g.stroke();
  g.strokeStyle = color; g.lineWidth = 6; g.stroke();
  g.beginPath(); g.moveTo(points[0][0],points[0][1]-1.5);
  for (let i=1;i<points.length;i++) g.lineTo(points[i][0],points[i][1]-1.5);
  g.strokeStyle = '#d6e2db51'; g.lineWidth = 1.1; g.stroke();
  g.restore();
  for (const [x,y] of [points[0], points.at(-1)]) circle(g,x,y,4.9,'#172536',color,1.7);
}

function plinth(g, x,y,w,h, color = '#486375') {
  polygon(g,[x,y+7,x+w,y+7,x+w+6,y+h+7,x+5,y+h+7],'#122234');
  polygon(g,[x,y,x+w,y,x+w,y+h-5,x+w-5,y+h,x,y+h],color,'#111f30',2);
  line(g,x+2,y+1,x+w-1,y+1,'#bfd1d768');
  line(g,x+1,y+h-1,x+w-7,y+h-1,'#1c2d3f',2);
}

function display(g, x,y,w,h,tone, trace) {
  plinth(g,x,y,w,h,'#526172');
  capsule(g,x+5,y+5,w-10,h-11,2,'#142638',tone+'88');
  for (let xx=x+10;xx<x+w-5;xx+=8) line(g,xx,y+8,xx,y+h-10,tone+'24');
  if (trace) {
    g.beginPath(); g.moveTo(x+9,y+h-12);
    const pattern = [0,2,-1,7,4,8,5,9,4,5];
    for (let i=0;i<pattern.length;i++) g.lineTo(x+9+i*(w-19)/9,y+h-12-pattern[i]*(h-16)/11);
    g.strokeStyle = tone; g.lineWidth = 1.6; g.stroke();
  }
  for (let i=0;i<3;i++) rect(g,x+7+i*5,y+h-5,3,1.4,i<2 ? tone : '#98a7b3');
}

function fan(g, x,y,r,tone, angle=0) {
  circle(g,x+2,y+4,r+4,'#132134'); circle(g,x,y,r+3,'#718491','#132438',2);
  circle(g,x,y,r,'#24394a','#a0adb4',1);
  g.save(); g.translate(x,y); g.rotate(angle);
  for (let i=0;i<6;i++) {
    g.rotate(Math.PI/3);
    polygon(g,[2,-3,r-3,-5,r-2,2,r-7,7,3,4],tone+'6d','#a6bec069');
  }
  g.restore();
  circle(g,x,y,r*0.25,'#748b94','#1a293e',2); circle(g,x,y,2.2,tone);
}

function tank(g,x,y,w,h,tone) {
  capsule(g,x+3,y+5,w,h,5,'#152438');
  capsule(g,x,y,w,h,4,'#244452','#7b9c9e');
  rect(g,x+3,y+5,w-6,h-10,tone+'55');
  rect(g,x+4,y+6,2,h-14,tone+'aa');
  rect(g,x-2,y+3,w+4,4,'#7b8d98'); rect(g,x-2,y+h-8,w+4,4,'#50657a');
  rect(g,x+w/2-2,y-4,4,5,'#6b8394');
}

function crate(g,x,y,w,h,tone,label) {
  plinth(g,x,y,w,h,'#665c56');
  rect(g,x+4,y+3,w-9,h-9,'#423f3f');
  line(g,x+5,y+6,x+w-9,y+h-8,'#7d7164',3);
  line(g,x+5,y+h-8,x+w-9,y+6,'#7d7164',3);
  rect(g,x+9,y+5,4,h-7,tone+'cf');
  rect(g,x+w-14,y+5,4,h-7,tone+'cf');
  text(g,label,x+w/2,y+h/2,9,cream,{align:'center'});
}

function planter(g,x,y,tone) {
  plinth(g,x,y,54,26,'#50645d'); rect(g,x+4,y+4,45,16,'#243d36');
  for (let i=0;i<5;i++) {
    const xx = x+9+i*8, yy = y+15+(i%2)*3;
    line(g,xx,yy+3,xx+1,yy-7,'#a5ed9e',1.4);
    polygon(g,[xx,yy,xx-4,yy-2,xx-3,yy-6,xx+2,yy-3],tone);
    polygon(g,[xx,yy-2,xx+4,yy-7,xx+7,yy-8,xx+5,yy-3],'#b9e5a0');
  }
}

// Fixed equipment leaves the portals and station interaction marks clear.
function furnish(g, {id,x,y,tone}) {
  g.save(); g.translate(x,y);
  switch (id) {
    case 'array':
      pipe(g,[[-91,51],[-91,-17],[-75,-33],[-48,-33]],'#528da7');
      plinth(g,-75,-37,67,52);
      circle(g,-44,-19,22,'#18384b','#89b8bd',2);
      circle(g,-44,-19,15,null,'#477d8e'); circle(g,-44,-19,7,null,'#477d8e');
      line(g,-63,-19,-25,-19,'#477d8e'); line(g,-44,-38,-44,0,'#477d8e');
      circle(g,-36,-25,2.6,tone); line(g,-44,-19,-31,-32,tone,1.6);
      display(g,23,-33,49,29,tone,true);
      break;
    case 'helm':
      polygon(g,[-88,-40,-60,-64,62,-64,89,-40,68,-22,-66,-22],'#111f30','#7397a9',2);
      for (const xx of [-67,-28,11,50]) {
        polygon(g,[xx,-56,xx+30,-56,xx+35,-36,xx-3,-36],'#284858','#537f92');
        line(g,xx+1,-52,xx+27,-52,'#aad0c9b0');
        for (let i=0;i<4;i++) rect(g,xx+2+i*7,-42,4,2,i%2 ? tone : '#8cc5be');
      }
      display(g,57,12,55,30,tone,true);
      plinth(g,-20,-10,39,20,'#485767'); rect(g,-12,-7,22,7,'#a88d65');
      break;
    case 'garden':
      pipe(g,[[79,55],[90,43],[90,-23],[75,-39],[31,-39]],'#559f8b');
      planter(g,-78,-35,tone); planter(g,19,-30,tone); planter(g,21,19,tone);
      display(g,-81,41,42,21,tone,false);
      break;
    case 'drive':
      pipe(g,[[-123,-24],[-123,45],[-111,59],[-55,59],[-42,46]],'#a57062');
      pipe(g,[[-104,-32],[-104,-49],[-87,-64],[-30,-64]],'#796e63');
      fan(g,-76,-22,32,tone,0.1); fan(g,-27,14,26,tone,0.2);
      display(g,35,-42,63,31,tone,true);
      break;
    case 'hub':
      circle(g,0,0,56,'#788c7625','#a3ae886d',1.5);
      circle(g,0,0,48,null,'#d8c38c42',1);
      for (let i=0;i<8;i++) {
        const a = i*Math.PI/4;
        line(g,Math.cos(a)*50,Math.sin(a)*50,Math.cos(a)*56,Math.sin(a)*56,'#ccba87',1.5);
      }
      display(g,-135,-40,54,27,tone,true); display(g,81,-40,54,27,tone,false);
      pipe(g,[[-131,26],[-131,58],[-119,70],[-87,70]],'#809789');
      pipe(g,[[131,26],[131,58],[119,70],[87,70]],'#809789');
      text(g,'11 / KST',0,-42,10,'#d6c9a4',{align:'center'});
      break;
    case 'lab':
      pipe(g,[[43,-49],[67,-49],[85,-32],[85,40]],'#6a9b9b');
      tank(g,47,-30,25,52,tone); tank(g,79,-20,17,36,'#a6c2f5');
      display(g,-88,-34,67,28,tone,true);
      plinth(g,18,33,67,26,'#677f89');
      for (let i=0;i<3;i++) {circle(g,31+i*19,44,6,'#263d4f',tone); circle(g,31+i*19,44,2,tone);}
      break;
    case 'dock':
      plinth(g,-81,-30,73,59,'#5a6178');
      polygon(g,[-78,-16,-63,-27,-26,-27,-13,-14,-13,13,-28,24,-64,24,-78,10],'#344158','#afb6c5',2);
      line(g,-45,-26,-45,23,'#152436',3);
      for (let i=0;i<5;i++) {
        line(g,-67+i*4,16,-65+i*4,21,tone,2);
        line(g,-36+i*4,-24,-34+i*4,-19,tone,2);
      }
      circle(g,-45,-1,7,'#1a2c41','#a786bd',2);
      display(g,27,-38,55,27,tone,false);
      break;
    case 'cargo':
      crate(g,32,-44,54,34,tone,'K4'); crate(g,76,-16,48,34,tone,'14');
      crate(g,31,6,42,33,tone,'5'); crate(g,-111,-32,44,31,tone,'02');
      pipe(g,[[-121,-40],[-121,46],[-110,58],[-76,58]],'#887f68');
      break;
    case 'coil':
      pipe(g,[[92,38],[105,24],[105,-20],[91,-34],[60,-34]],'#5794bb');
      tank(g,25,-26,29,66,tone); tank(g,63,-22,29,65,tone);
      for (let yy=-16;yy<=24;yy+=10) {
        line(g,26,yy,54,yy,'#71b8e6bd',1.5); line(g,64,yy+4,92,yy+4,'#71b8e6bd',1.5);
      }
      display(g,-98,-30,70,27,tone,true);
      break;
  }
  g.restore();
}

function rim(g, edges) {
  for (const [index, segments] of edges.entries()) for (const [x,y,xx,yy] of segments) {
    line(g,x,y,xx,yy,'#111e2f',8);
    line(g,x,y,xx,yy,['#91a9af','#6a8295','#567182','#708d99'][index],2);
    if (xx-x > 25) {
      for (let k=x+12;k<xx-9;k+=28) rect(g,k,y-2,4,4,'#aeb7ad');
    } else if (yy-y > 25) {
      for (let k=y+12;k<yy-9;k+=28) rect(g,x-2,k,4,4,'#aeb7ad');
    }
  }
}

function paintDeck(g) {
  const {shape,edges} = footprint();
  starField(g);
  hull(g,shape,edges);
  g.save(); g.clip(shape);
  for (const box of hallBoxes) hall(g,box);
  for (const [i, room] of rooms.entries()) { panels(g,room,roomBoxes[i]); furnish(g,room); }
  g.restore();
  rim(g,edges);
  for (const [i, {name,tone}] of rooms.entries()) {
    const {l,t} = roomBoxes[i];
    const title = name.toUpperCase();
    g.font = `750 17px ${sans}`;
    const size = g.measureText(title).width;
    polygon(g,[l+11,t+10,l+size+58,t+10,l+size+49,t+36,l+11,t+36],'#172536','#6c8490');
    rect(g,l+12,t+11,3,24,tone);
    text(g,String(i+1).padStart(2,'0'),l+21,t+23,11,tone);
    text(g,title,l+43,t+23,17,cream,{family:sans,weight:750});
  }
}

// Station pictograms use a 20×20 local coordinate system and keep their backing
// shape in dimmed rooms, so interactivity doesn't rely on a colored dot alone.
const symbols = [
  'M10 17V10m-3 7h6m-5-8a3 3 0 0 1 4 0M5 7a7 7 0 0 1 10 0M2 4a11 11 0 0 1 16 0',
  'M10 1v4m0 10v4M1 10h4m10 0h4M10 5l5 5-5 5-5-5Z',
  'M10 18v-7m0 1C3 12 2 8 2 5c6 0 8 3 8 7Zm0 2c7-1 8-5 8-10-5 1-8 4-8 10Z',
  'M10 2v3m0 10v3M2 10h3m10 0h3M4 4l2 2m8 8 2 2m0-12-2 2m-8 8-2 2M10 6a4 4 0 1 1 0 8 4 4 0 0 1 0-8Z',
  'M3 15V5h4l3 3h7v7ZM2 11h16m-8-7v2m5-4v4',
  'M10 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16Zm0 9 4-5M5 11H4m2-4L5 6',
  'M3 6l7-4 7 4v8l-7 4-7-4Zm0 0 7 4 7-4m-7 4v8M6 4l7 4',
  'M10 1v18M2 5l16 10M2 15 18 5M7 3l3 3 3-3m-6 14 3-3 3 3M3 8l4-1-1-4m11 9-4 1 1 4M3 12l4 1-1 4m11-9-4-1 1-4',
];

function station(g,{x,y,index,tone,symbol},state,now) {
  const active = state === 'preview' || state === 'task';
  const done = state === 'done';
  const light = done ? '#acd1ba' : active ? tone : '#829eaf';
  if (active) {
    g.globalAlpha = 0.52 + 0.16*Math.sin(now/440+index);
    circle(g,x,y,20,null,light,1.5);
    g.globalAlpha = 1;
  }
  polygon(g,[x-10,y-15,x+10,y-15,x+15,y-10,x+15,y+10,x+10,y+15,x-10,y+15,x-15,y+10,x-15,y-10],
    active ? '#122238' : '#152637',light,active ? 2 : 1.4);
  rect(g,x-5,y+17,10,2,light);
  g.save(); g.translate(x-10,y-10);
  g.strokeStyle = active ? cream : light;
  g.lineWidth = 1.65; g.lineJoin = 'round'; g.lineCap = 'round';
  g.stroke(done ? symbol.done : symbol.normal);
  g.restore();
}

function emergency(g, now) {
  const {x,y} = button;
  circle(g,x,y+2,20,'#121e30','#b37b67',1.4);
  circle(g,x,y,15,'#50353b','#ffad87',1.6);
  circle(g,x,y,10,'#de6059','#ffd2af',1.3);
  line(g,x,y-5,x,y+1,'#fff2d8',2.5); circle(g,x,y+5,1.4,'#fff2d8');
  for (let i=0;i<4;i++) {
    const angle = Math.PI*(i/2+0.25);
    circle(g,x+23*Math.cos(angle),y+23*Math.sin(angle),1.7,
      Math.sin(now/340)>0 ? '#ff9d71' : '#a25c53');
  }
}

function maskVision(g, view) {
  const {x,y,vision} = view;
  if (vision > 0) {
    const vignette = g.createRadialGradient(x,y,vision*0.52,x,y,vision);
    vignette.addColorStop(0,'#050b1600');
    vignette.addColorStop(0.83,'#050b163d');
    vignette.addColorStop(1,'#050b16b5');
    rect(g,0,0,width,height,vignette);
  } else {
    rect(g,0,0,width,height,'#050b1694');
  }
}

function crosshair(g, x,y, now) {
  const r = 9+Math.sin(now/115)*1.5;
  circle(g,x,y,r,null,'#fff0d1',1.25);
  for (const [dx,dy] of [[-1,0],[1,0],[0,-1],[0,1]]) {
    line(g,x+dx*(r+2),y+dy*(r+2),x+dx*(r+6),y+dy*(r+6),'#ffc881',1.5);
  }
  circle(g,x,y,1.7,'#fff0d1');
}

function wreck(g, {x,y}) {
  polygon(g,[x-22,y+3,x-11,y-9,x+9,y-8,x+21,y+4,x+13,y+10,x-13,y+10],'#132031','#dd897d',1.4);
  polygon(g,[x-13,y+3,x-5,y-6,x+1,y-1,x-4,y+2,x+4,y+6,x-5,y+8],'#435263');
  polygon(g,[x+7,y-6,x+17,y+3,x+11,y+7,x+2,y+3,x+7,y],'#637382');
  line(g,x-2,y-3,x+1,y-11,'#ffac78',1.5); line(g,x+3,y-2,x+8,y-9,'#ffdf8e',1.4);
}

function sprite(g, {id,name}, color, parts, actor, now, preview) {
  const {x,y,moving,dead} = actor;
  const index = crew.findIndex(c => c.id === id);
  const clock = now/1000*(moving ? 7 : 3) + index*1.7;
  const bob = Math.sin(clock)*(moving ? 3 : 2.2);
  const alpha = dead ? 0.55 : 1;
  g.save(); g.globalAlpha = alpha;
  if (id === 'pilot' && !preview) circle(g,x,y,15,null,color+'b3',1.6);
  g.beginPath(); g.ellipse(x,y+3,19,5.5,0,0,Math.PI*2); g.fillStyle = '#07101bbd'; g.fill();
  const jet = 6+(1+Math.sin(clock*2.1))*1.8;
  polygon(g,[x-5,y-7+bob,x,y-7+bob+jet,x+5,y-7+bob],'#a7c4cc82');
  polygon(g,[x-3,y-8+bob,x,y-5+bob+jet*0.72,x+3,y-8+bob],color);
  g.save(); g.translate(x,y-23+bob); g.rotate(Math.sin(clock*0.75)*0.045); g.scale(0.44,0.44); g.translate(-64,-45);
  g.lineJoin = 'round'; g.lineCap = 'round'; g.lineWidth = 2.4;
  for (const [path, fill, stroke] of parts) {
    if (fill !== 'none') { g.fillStyle = fill === 'accent' ? color : fill; g.fill(path); }
    if (stroke !== 'none') { g.strokeStyle = stroke; g.stroke(path); }
  }
  g.restore();
  g.font = `750 15px ${sans}`;
  // Reserve just the nameplate width, while retaining a small visible color key.
  const label = name.length > 18 ? `${name.slice(0,17)}…` : name;
  const size = g.measureText(label).width+23;
  const left = Math.max(3, Math.min(width-size-3,x-size/2));
  capsule(g,left,y+10,size,21,4,'#0e192ae8','#6a87988a');
  rect(g,left+6,y+18,4,5,color);
  text(g,label,left+15,y+20.5,15,cream,{family:sans,weight:750});
  g.restore();
}

const previewActors = starts.map(({x,y},i) => ({id:crew[i].id,x,y,moving:false,dead:false}));

export function createRenderer(canvas) {
  const g = canvas.getContext('2d');
  const backdrop = canvas.ownerDocument.createElement('canvas');
  const back = backdrop.getContext('2d');
  let backScale = 0;
  const meshes = new Map(crew.map(({id}) => [id,rigFor(id).map(([path,fill,stroke='#0b1420']) => [new Path2D(path),fill,stroke])]));
  const doneMark = new Path2D('M4 10l4 4 8-8');
  const posts = stations.map((post,index) => ({...post,index,tone:rooms.find(room => room.name === post.room).tone,
    symbol:{normal:new Path2D(symbols[index]),done:doneMark}}));
  const sprites = new Map();
  let wasPreview = true;
  let frame = 0;

  function fit(w,h) {
    const scale = Math.min(w/width,h/height);
    return {scale,left:(w-width*scale)/2,top:(h-height*scale)/2};
  }

  function draw(view, nowMs = 0, aim = null) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = canvas.ownerDocument.defaultView?.devicePixelRatio || 1;
    const pw = Math.max(1, Math.round(w*dpr)), ph = Math.max(1, Math.round(h*dpr));
    if (canvas.width !== pw) canvas.width = pw;
    if (canvas.height !== ph) canvas.height = ph;
    const {scale,left,top} = fit(pw,ph);
    const artScale = scale > 1.25 ? 2 : 1.25;
    if (artScale !== backScale) {
      backdrop.width = width*artScale; backdrop.height = height*artScale;
      back.setTransform(artScale,0,0,artScale,0,0); paintDeck(back);
      backScale = artScale;
    }
    g.setTransform(1,0,0,1,0,0); rect(g,0,0,pw,ph,'#070e1c');
    g.setTransform(scale,0,0,scale,left,top);
    g.drawImage(backdrop,0,0,width,height);
    starGlints(g,nowMs);
    g.save(); g.beginPath(); g.rect(0,0,width,height); g.clip();

    const preview = !view;
    if (preview !== wasPreview) sprites.clear();
    wasPreview = preview;
    const dt = Math.max(0,nowMs-frame);
    frame = nowMs;
    const follow = 1-Math.exp(-dt/57);
    const roster = preview ? crew : view.roster;
    const actors = preview ? previewActors : view.visible;
    for (const post of posts) station(g,post,preview ? 'preview' : 'idle',nowMs);
    emergency(g,nowMs);
    if (!preview) {
      maskVision(g,view);
      for (const task of view.tasks) {
        const post = posts.find(item => item.id === task.id);
        if (post) station(g,post,task.done ? 'done' : 'task',nowMs);
      }
      for (const body of view.bodies) wreck(g,body);
    }
    if (aim) crosshair(g,aim.x,aim.y,nowMs);
    for (const id of sprites.keys()) {
      if (!actors.some(actor => actor.id === id)) sprites.delete(id);
    }
    for (const actor of actors) {
      const seat = roster.find(person => person.id === actor.id);
      if (!seat) continue;
      let at = sprites.get(seat.id);
      if (!at) {at = {x:actor.x,y:actor.y,moving:actor.moving,dead:actor.dead}; sprites.set(seat.id,at);}
      const dx = actor.x-at.x, dy = actor.y-at.y;
      const mix = dx*dx+dy*dy>10000 || at.dead !== actor.dead ? 1 : follow;
      at.x += dx*mix; at.y += dy*mix; at.moving = actor.moving; at.dead = actor.dead;
      sprite(g,seat,accentFor(seat.id,seat.color),meshes.get(seat.id) ?? meshes.get('pilot'),at,nowMs,preview);
    }
    g.restore();
  }

  function point(clientX,clientY) {
    const bounds = canvas.getBoundingClientRect();
    const {scale,left,top} = fit(bounds.width,bounds.height);
    if (!scale) return {x:0,y:0};
    return {
      x:Math.max(0,Math.min(width,(clientX-bounds.left-left)/scale)),
      y:Math.max(0,Math.min(height,(clientY-bounds.top-top)/scale)),
    };
  }

  return {draw,point};
}
