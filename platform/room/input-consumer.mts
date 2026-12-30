import { mountInput, type InputOptions } from '@bagle/room/input';

type Steering = Readonly<{ x: number; z: number }>;

export function mountCourierControls(
  surface: HTMLElement,
  touch: InputOptions['touch'],
  steer: (movement: Steering) => void,
  collect: () => void,
) {
  const input = mountInput(surface, { touch });
  return {
    tick() {
      const { x, z, interactions } = input.sample();
      steer({ x, z });
      for (let edge = 0; edge < interactions; edge++) collect();
    },
    dispose: input.dispose,
  };
}
