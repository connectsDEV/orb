import { controlPort } from '../lease.mjs';

const scopeMs = 8000;
const maxDrift = 5;
const maxCourseOffset = 15;
const difference = (a, b) => Math.abs((a - b + 540) % 360 - 180);
const fields = ['kind', 'observationId', 'heading'];

/** A leased watch can propose a bearing, but only the local pilot can adopt it
 * as a visible reference. The watch never receives native control callbacks. */
export function createNavigationWatch({ clock, position, show }) {
  let authority, run, observation, advice, lastId = 0;

  function clearAdvice() {
    observation = undefined;
    if (advice) {
      advice = undefined;
      show(undefined);
    }
  }

  const seat = controlPort({
    seatId: 'navigation-watch',
    clock,
    neutral() {
      authority = run = undefined;
      clearAdvice();
    },
    apply(order, current) {
      if (!observation || order.observationId !== observation.id ||
          difference(order.heading, current.planned) > maxCourseOffset) return;
      advice = Object.freeze({ observationId: observation.id, heading: order.heading, mark: current.mark, accepted: false });
      show(advice);
      return advice;
    },
  });

  function end() {
    if (authority) seat.revoke(authority);
  }

  function refresh() {
    if (!authority || seat.expire()) return;
    const current = position();
    if (!current || current.run !== run) {
      end();
      return;
    }
    if (observation && (observation.leg !== current.leg || clock() >= observation.expiresAtMs ||
        difference(observation.heading, current.heading) > maxDrift)) clearAdvice();
    return current;
  }

  const host = Object.freeze({
    bind(binding) {
      refresh();
      const current = position();
      if (!current || !seat.bind(binding)) return false;
      authority = { memberId: binding.memberId, generation: binding.generation, epoch: binding.epoch };
      run = current.run;
      return true;
    },
    revoke(binding) {
      return seat.revoke(binding);
    },
    observe() {
      const current = refresh();
      if (!current) return;
      observation ??= Object.freeze({
        id: ++lastId, leg: current.leg, heading: current.heading, planned: current.planned,
        mark: current.mark, expiresAtMs: clock() + scopeMs,
      });
      return observation;
    },
    recommend(ticket, message) {
      if (!message || typeof message !== 'object' || Object.keys(message).length !== fields.length ||
          !fields.every(field => Object.hasOwn(message, field))) return false;
      const { kind, observationId, heading } = message;
      if (kind !== 'recommend-course' || !Number.isInteger(heading) || heading < 0 || heading >= 360) return false;
      const current = refresh();
      if (!current || !observation || advice || observationId !== observation.id ||
          difference(heading, current.planned) > maxCourseOffset) return false;
      return seat.submit(ticket, { observationId, heading });
    },
  });

  return Object.freeze({
    host,
    step() {
      const current = refresh();
      if (current) return seat.step(current);
    },
    accept(observationId) {
      if (!refresh() || !advice || advice.accepted || advice.observationId !== observationId) return false;
      advice = Object.freeze({ ...advice, accepted: true });
      show(advice);
      return true;
    },
    end,
  });
}
