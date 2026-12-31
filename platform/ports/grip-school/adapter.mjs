import { controlPort } from '../lease.mjs';

const driverFields = ['epoch', 'grip', 'brake', 'gong', 'sand'];
const signalFields = ['kind', 'window', 'epoch'];
const exact = (input, fields) => input && typeof input === 'object' && !Array.isArray(input)
  && Object.keys(input).length === fields.length && fields.every(field => Object.hasOwn(input, field));

export function createGripCrew({ clock, state, controls, signal }) {
  let hasDriverInput = false;
  let lastStop;
  let lastDeparture;

  const driver = controlPort({
    seatId: 'driver',
    clock,
    apply(frame) {
      if (frame.epoch !== state()?.inputEpoch) return;
      hasDriverInput = true;
      controls(frame);
    },
    neutral: clearInput,
  });
  const conductor = controlPort({
    seatId: 'conductor',
    clock,
    apply(command) {
      if (!eligible(command)) return;
      if (command.kind === 'stop') lastStop = command.window;
      else lastDeparture = command.window;
      signal(command.kind);
    },
  });

  function eligible({ kind, window, epoch }) {
    const current = state();
    if (current?.inputEpoch !== epoch) return false;
    return kind === 'stop'
      ? window === current.stopWindow && window !== lastStop
      : window === current.departureWindow && window !== lastDeparture;
  }

  function driverInput(input) {
    if (!exact(input, driverFields)) return;
    const { epoch, grip, brake, gong, sand } = input;
    if (!Number.isSafeInteger(epoch) || epoch !== state()?.inputEpoch
      || (grip !== 'open' && grip !== 'hold' && grip !== 'close')
      || typeof brake !== 'boolean' || typeof gong !== 'boolean' || typeof sand !== 'boolean') return;
    return { epoch, grip, brake, gong, sand };
  }

  function conductorInput(input) {
    if (!exact(input, signalFields)) return;
    const { kind, window, epoch } = input;
    if ((kind !== 'stop' && kind !== 'departure')
      || typeof window !== 'string' || !Number.isSafeInteger(epoch)) return;
    const command = { kind, window, epoch };
    if (eligible(command)) return command;
  }

  function clearInput() {
    if (!hasDriverInput) return;
    hasDriverInput = false;
    controls(null);
  }

  const roles = new Map([
    ['driver', { port: driver, capture: driverInput }],
    ['conductor', { port: conductor, capture: conductorInput }],
  ]);
  const host = {
    read: state,
    bind(role, grant) {
      const seat = roles.get(role);
      if (!seat || !grant) return false;
      for (const other of roles.values()) {
        if (other !== seat && other.member === grant.memberId && !other.port.expire()) return false;
      }
      if (!seat.port.bind(grant)) return false;
      seat.member = grant.memberId;
      return true;
    },
    revoke(role, grant) {
      return roles.get(role)?.port.revoke(grant) ?? false;
    },
    submit(role, ticket, input) {
      const seat = roles.get(role);
      const payload = seat?.capture(input);
      return payload !== undefined && seat.port.submit(ticket, payload);
    },
  };

  return {
    host,
    step() {
      driver.step();
      conductor.step();
      return hasDriverInput;
    },
    expire() {
      const driverIdle = driver.expire();
      const conductorIdle = conductor.expire();
      return driverIdle && conductorIdle;
    },
    clearInput,
  };
}
