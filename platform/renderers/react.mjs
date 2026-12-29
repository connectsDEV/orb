import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

function Lane({ cell }) {
  return h('ol', { className: 'beacon-lane orbit' }, Array.from({ length: 9 }, (_, key) =>
    h('li', { className: 'beacon-cell', key, 'aria-current': key === cell || undefined }, key)));
}

export function react(parent) {
  const root = createRoot(parent);
  return {
    place(cell) { flushSync(() => root.render(h(Lane, { cell }))); },
    read: () => Number(parent.querySelector('[aria-current="true"]').textContent),
    destroy: () => root.unmount(),
  };
}
