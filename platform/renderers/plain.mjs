export function plain(parent) {
  const lane = document.createElement('ol');
  lane.className = 'beacon-lane';
  for (let i = 0; i < 9; i++) {
    const tile = document.createElement('li');
    tile.className = 'beacon-cell';
    tile.textContent = i;
    lane.append(tile);
  }
  parent.append(lane);
  let active;
  return {
    place(cell) {
      active?.removeAttribute('aria-current');
      active = lane.children[cell];
      active.setAttribute('aria-current', 'true');
    },
    read: () => Number(lane.querySelector('[aria-current]').textContent),
    destroy: () => lane.remove(),
  };
}
