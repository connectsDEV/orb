import { controlPort } from '../lease.mjs';

const driverFields = ['epoch', 'grip', 'brake', 'gong', 'sand'];
const signalFields = ['kind', 'window', 'epoch'];
const exact = (input, fields) => input && typeof input === 'object' && !Array.isArray(input)
  && Object.keys(input).length === fields.length && fields.every(field => Object.hasOwn(input, field));

export function createGripCrew({ clock, state, controls, signal }) {
  let driverMember;
  let conductorMember;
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
    neutral() {
      hasDriverInput = false;
      controls(null);
    },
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

  const host = {
    read: state,
    bind(role, grant) {
      if (role === 'driver') {
        if (grant.memberId === conductorMember && !conductor.expire()) return false;
        if (!driver.bind(grant)) return false;
        driverMember = grant.memberId;
        return true;
      }
      if (role === 'conductor') {
        if (grant.memberId === driverMember && !driver.expire()) return false;
        if (!conductor.bind(grant)) return false;
        conductorMember = grant.memberId;
        return true;
      }
      return false;
    },
    revoke(role, grant) {
      if (role === 'driver') return driver.revoke(grant);
      if (role === 'conductor') return conductor.revoke(grant);
      return false;
    },
    submit(role, ticket, input) {
      if (role === 'driver') {
        if (!exact(input, driverFields)) return false;
        const { epoch, grip, brake, gong, sand } = input;
        if (!Number.isSafeInteger(epoch) || epoch !== state()?.inputEpoch
          || (grip !== 'open' && grip !== 'hold' && grip !== 'close')
          || typeof brake !== 'boolean' || typeof gong !== 'boolean' || typeof sand !== 'boolean') return false;
        return driver.submit(ticket, { epoch, grip, brake, gong, sand });
      }
      if (role === 'conductor') {
        if (!exact(input, signalFields)) return false;
        const { kind, window, epoch } = input;
        if ((kind !== 'stop' && kind !== 'departure')
          || typeof window !== 'string' || !Number.isSafeInteger(epoch)) return false;
        const command = { kind, window, epoch };
        return eligible(command) && conductor.submit(ticket, command);
      }
      return false;
    },
  };

  return {
    host,
    step() {
      driver.step();
      conductor.step();
      return hasDriverInput;
    },
    clearInput() {
      if (!hasDriverInput) return;
      hasDriverInput = false;
      controls(null);
    },
  };
}
