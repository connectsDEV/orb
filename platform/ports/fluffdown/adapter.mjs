import { controlPort } from '../lease.mjs';

const controls = new WeakMap();

/** Trusted host only: attach to the local Zombies referee after its Robot claims slot 1. */
export function openCompanionControl(arena, { seatId, clock }) {
  const [player, robot] = arena.p;
  const hasSeat = () => arena.game === 'zombies' && !arena.over &&
    arena.p[0] === player && arena.p[1] === robot && arena.mate(robot);
  const canMove = () => hasSeat() && arena.live && player.state === 0 && robot.state === 0;
  if (controls.has(arena) || !hasSeat()) return null;

  let port = controlPort({ seatId, clock, apply(side, context) {
    if (context && canMove() && context.robot === robot && context.player === player) {
      return context.move(robot, player, side, context.dt, arena.open);
    }
  } });
  controls.set(arena, {
    step: port.step,
    discard: () => port.step(),
    close: () => { port = undefined; },
  });
  return Object.freeze({
    bind: grant => port !== undefined && hasSeat() && port.bind(grant),
    revoke: grant => port !== undefined && port.revoke(grant),
    expire: () => port === undefined || port.expire(),
    submit(ticket, input) {
      if (!port || !canMove() || !input || typeof input !== 'object' ||
          Object.keys(input).length !== 2 || !Object.hasOwn(input, 'seatId') || !Object.hasOwn(input, 'side')) return false;
      const { seatId: target, side } = input;
      if (target !== seatId || (side !== 'left' && side !== 'right')) return false;
      return port.submit(ticket, side === 'left' ? 1 : -1);
    },
  });
}

/** Called only after the native incapacitation and special companion behavior checks. */
export function stepCompanionControl(arena, robot, player, dt, move) {
  return controls.get(arena)?.step({ robot, player, dt, move });
}

/** Drop a decision when the native movement branch did not run on this tick. */
export function finishCompanionTick(arena) {
  controls.get(arena)?.discard();
}

export function closeCompanionControl(arena) {
  const control = controls.get(arena);
  if (!control) return;
  control.close();
  controls.set(arena, null);
}
