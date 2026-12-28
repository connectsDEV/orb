// A project keeps its preparation. A pupil owns a visit, not the station:
// only committing a choice or starting a counter reserves the final step.
globalThis.Workshop = (() => {
  "use strict";
  const SET = 2, HANDLE = 3, PREVENT = 4, RECOVER = 1.5, REST = 14;
  const INPUT_INTERVAL = 0.55;
  const FINISH_INTERVAL = 1.5, INSPECTION = 2;
  const ESTIMATED_PREPARATION = SET + 3 * INPUT_INTERVAL + 3 * FINISH_INTERVAL;
  const common = Object.freeze({
    help: "Sign off",
    prank: "Slip the fastener",
    warning: "Loose fastener",
    prevent: "Secure it",
    damage: "Unfastened work",
    repair: "Refasten",
    instructions: "Check the fastener before you sign off. Preparation is saved.",
    tell: "Secure the loose fastener before the work comes apart.",
    effect: "The work has come loose. Refasten it to restore the project.",
    attempt: "try to unfasten",
    handled: "handled the work",
  });
  const rooms = new Map();
  function register(kind, card) {
    if (!Campus.stations.some((s) => s.kind === kind && kind !== "bell") || rooms.has(kind))
      throw new Error(`Unknown or repeated school project: ${kind}`);
    rooms.set(kind, Object.freeze({ ...common, ...card }));
  }
  const card = (mark) => rooms.get(mark.station.kind) ?? common;
  const none = Object.freeze([]);
  const systems = [
    { system: "lights", station: "flask", label: "Lights out", repair: "Restore power" },
    { system: "alarm", station: "bell", label: "False fire alarm", repair: "Reset alarm" },
  ];
  let round = 0;

  function open({ marks, seed, prankster, now, reach, visible, commit, discover, finish, notice, moveCart }) {
    const deal = ++round;
    const visits = new Map();
    const serials = new Map();
    let current = null, availableAt = 0, plane = null;
    const pending = new Map();
    for (const mark of marks.values()) {
      mark.prepared = mark.ready;
      mark.lock = null;
    }

    function token(actor) {
      const n = (serials.get(actor) ?? 0) + 1;
      serials.set(actor, n);
      return `${deal}:${actor.id}:${n}`;
    }
    function wait(actor) {
      return actor.id === prankster ? Math.max(0, availableAt - now()) : 0;
    }
    const canPrank = (actor) => actor.id === prankster && !current && wait(actor) === 0;
    const emergency = () => current?.emergency ?? null;
    let mapOffers, systemNumber = 0;
    function sabotages(actor) {
      if (!canPrank(actor) || visits.has(actor)) return none;
      mapOffers ??= Object.freeze(systems.map(({ system, label }) =>
        Object.freeze({ type: "sabotage", system, label, token: token(actor) })));
      return mapOffers;
    }
    function sabotage(actor, action) {
      if (action.type !== "sabotage" ||
          !sabotages(actor).some((a) => a.system === action.system && a.token === action.token))
        return "No sabotage available. Check the map again.";
      const option = systems.find((s) => s.system === action.system);
      const mark = marks.get(option.station);
      const { station, label, system } = option;
      current = {
        stage: "system", option, mark, token: `${deal}:reset:${++systemNumber}`,
        emergency: Object.freeze({ station, label, system, room: mark.station.room }),
      };
      availableAt = now() + REST;
      mapOffers = null;
      commit(mark, actor, system);
      return "";
    }
    const distraction = (actor) => plane?.target === actor ? plane.notice : null;
    function clear(actor, id) {
      if (!plane || plane.target !== actor || plane.notice.id !== id) return "That plane is gone.";
      plane = null;
      notice(actor, "Plane cleared · your work is still here.");
      return "";
    }
    function inRange(actor, visit) {
      return visit.actor !== actor && visit.stage === "prepare" && visible(actor, visit.actor, 82);
    }
    function planeActions(actor) {
      if (plane || !canPrank(actor) || visits.has(actor)) return none;
      const offers = [];
      for (const visit of visits.values()) {
        if (!inRange(actor, visit)) continue;
        // Only a pupil who could make this throw gets an offer. Board presses
        // don't retarget it; leaving or completing the visit invalidates it.
        visit.offer ??= token(actor);
        offers.push({ type: "plane", target: visit.actor.id, job: visit.offer,
          station: visit.mark.station.id, label: `Distract ${Campus.seats[visit.actor.id].name}` });
      }
      return offers;
    }
    function interrupt(actor, people, action) {
      const target = people[action.target];
      const visit = visits.get(target);
      if (!visit || !action.job || action.type !== "plane" || visit.offer !== action.job ||
          visit.mark.station.id !== action.station || !inRange(actor, visit) || visits.has(actor) ||
          plane || !canPrank(actor)) return "No clear throw · choose someone preparing nearby.";
      availableAt = now() + REST;
      mapOffers = null;
      plane = { target, notice: Object.freeze({ label: "Paper plane", until: now() + 5, id: token(target) }) };
      release(visit, "Paper plane! Your work is saved. Clear it or keep moving.", "paper");
      notice(actor, `Paper plane · ${Campus.seats[target.id].name} paused.`, "paper");
      return "";
    }
    function local(actor, mark) {
      return current?.mark === mark && current.stage !== "handling" && current.stage !== "system" &&
        visible(actor, mark.station, current.stage === "tell" ? 250 : 485);
    }
    function effect(actor, mark) {
      if (!local(actor, mark)) return null;
      // Allocate a reference at first disclosure, not at an offsite action.
      // Reading the same effect twice cannot spend it or create a sighting.
      let item = current.disclosures.get(actor);
      if (!item || item.stage !== current.stage) {
        const warning = current.stage === "tell";
        const room = card(mark);
        item = Object.freeze({
          id: item?.id ?? token(actor), station: mark.station.id, stage: current.stage,
          label: warning ? room.warning : room.damage,
          detail: warning ? room.tell : room.effect, until: current.until,
          cue: warning ? null : room.cue ?? null,
        });
        current.disclosures.set(actor, item);
      }
      return item;
    }
    function canReport(actor, mark) {
      return !!mark.mess && !mark.mess.reported &&
        local(actor, mark) && reach(actor, mark.station);
    }
    function consume(actor, mark, id) {
      if (!canReport(actor, mark) || id !== effect(actor, mark).id) return false;
      discover(actor, mark);
      mark.mess.reported = true;
      return true;
    }
    function actions(actor, mark) {
      const station = mark.station;
      if (visits.has(actor) || !reach(actor, station)) return none;
      if (current?.stage === "system" && current.mark === mark) {
        if (current.responder) return none;
        return [{ type: "restore", station: station.id, system: current.option.system,
          token: current.token, label: current.option.repair }];
      }
      if (station.kind === "bell" || mark.lock) return none;
      if (current?.mark === mark) {
        const item = effect(actor, mark);
        if (!item) return none;
        const room = card(mark);
        return [{ type: "counter", station: station.id, incident: item.id, stage: item.stage,
          label: item.stage === "tell" ? room.prevent : room.repair }];
      }
      if (mark.pending || distraction(actor)) return none;
      return [{ type: "work", station: station.id,
        label: mark.prepared ? `Check ${station.label}` : station.name }];
    }

    function release(visit, text, cue) {
      const { actor, mark } = visit;
      if (mark.lock === visit) mark.lock = null;
      visits.delete(actor);
      actor.mood = "idle";
      actor.thinkAt = now() + 1.5;
      if (text) notice(actor, text, cue);
    }
    function stage(visit, name, cost = 0) {
      visit.id = token(visit.actor);
      visit.stage = name;
      visit.until = cost ? now() + cost : null;
      visit.public = null;
    }
    // The same in-reach work offer that tells a human to check rather
    // than prepare is the only way to know setup can be skipped.
    function preparationEstimate(actor, mark) {
      const work = actions(actor, mark).find((a) => a.type === "work");
      return work && mark.prepared ? 0 : ESTIMATED_PREPARATION;
    }
    function reserve(visit) {
      visit.mark.lock = visit;
      for (const other of visits.values())
        if (other !== visit && other.mark === visit.mark)
          release(other, "Another pupil took the final step. Your preparation is saved.");
    }
    function start(actor, mark, action) {
      const station = mark.station;
      if (!reach(actor, station)) return `Move closer to ${station.label}.`;
      const option = actions(actor, mark).find((a) => a.type === action.type);
      if (!option || action.station !== station.id || option.incident !== action.incident ||
          option.stage !== action.stage || option.token !== action.token || option.system !== action.system)
        return "The station has changed. Check the available action.";
      const visit = { actor, mark, next: now() + INPUT_INTERVAL, choice: null };
      visits.set(actor, visit);
      actor.goal = null;
      actor.route = [];
      actor.walking = false;
      actor.mood = "working";
      if (action.type === "restore") {
        current.responder = actor;
        stage(visit, "restore", RECOVER);
      } else if (action.type === "counter") {
        reserve(visit);
        stage(visit, "counter", RECOVER);
      } else if (mark.prepared) {
        stage(visit, "choose");
        visit.next = now() + INSPECTION;
      } else {
        mark.puzzle ??= Chores.prepare(station.kind, (seed + station.index + 1) >>> 0);
        if (mark.puzzle.view().solved) stage(visit, "setting", SET);
        else stage(visit, "prepare");
      }
      return "";
    }
    function job(actor) {
      const visit = visits.get(actor);
      if (!visit) return null;
      const { mark, id, stage: step, until, choice } = visit;
      const room = card(mark);
      const available = step === "choose" && canPrank(actor);
      const blocked = !!emergency() && step === "choose";
      if (visit.public && visit.offeredPrank === available && visit.blocked === blocked) return visit.public;
      const { kind, name, id: station } = mark.station;
      let choices = none, board = null, label, detail;
      switch (step) {
        case "prepare":
          board = mark.puzzle.view();
          label = board.finishing ? "Finish the project" : name;
          detail = board.finishing ? board.prompt : "First, prepare the materials. Your work stays here if you leave.";
          break;
        case "setting":
          label = "Saving the preparation";
          detail = "Stay here to finish setting up.";
          break;
        case "choose": {
          if (blocked) {
            label = "Sign-off paused";
            detail = "Emergency! Leave to help, or wait here. Your progress is saved.";
            break;
          }
          label = "Final check";
          detail = room.instructions;
          const offer = (choice, label) => Object.freeze({ type: "commit", job: id, choice, label });
          choices = [offer("help", room.help)];
          if (available) choices.push(offer("prank", room.prank));
          Object.freeze(choices);
          break;
        }
        case "handling":
          label = choice === "prank" ? room.prank : room.help;
          detail = "Committed · the clock is running. Nearby pupils can see you working.";
          break;
        case "restore":
          label = current.option.repair;
          detail = "Resetting the system · sign-offs will resume.";
          break;
        case "counter":
          label = mark.mess ? room.repair : room.prevent;
          detail = "Committed · keep the work in place.";
          break;
      }
      visit.offeredPrank = available;
      visit.blocked = blocked;
      const picture = step === "counter" ? (mark.mess ? "repair" : "prevent")
        : step === "choose" && mark.ready ? "ready" : step;
      visit.public = Object.freeze({ id, kind, station, stage: step, board, choices, until, label, detail, choice, picture });
      return visit.public;
    }
    function input(actor, action) {
      const visit = visits.get(actor);
      if (!visit || action.job !== visit.id) return "That step has ended.";
      const { mark } = visit;
      if (mark.lock || visit.stage === "restore") return "Already committed. Finish this step first.";
      if (action.type === "cancel") {
        release(visit, "You left the station. Preparation stays here.");
        return "";
      }
      if (!reach(actor, mark.station)) return "Move back to the station.";
      if (action.type === "press" && visit.stage === "prepare") {
        const problem = mark.puzzle.press(action.control);
        if (problem) return problem;
        const board = mark.puzzle.view();
        // A board is shared. An input issued against an older arrangement
        // cannot undo someone else's newer move or claim it twice.
        for (const other of visits.values()) {
          if (other.mark !== mark || other.stage !== "prepare") continue;
          if (board.solved) stage(other, "setting", SET);
          else {
            stage(other, "prepare");
            if (board.finishing) other.next = now() + FINISH_INTERVAL;
          }
        }
        return "";
      }
      if (action.type !== "commit" || visit.stage !== "choose" ||
          !job(actor).choices.some((option) => option.choice === action.choice))
        return "That choice isn't available now.";
      reserve(visit);
      visit.choice = action.choice;
      stage(visit, "handling", HANDLE);
      if (action.choice === "prank") {
        mapOffers = null;
        current = { mark, stage: "handling", actor, disclosures: new Map() };
      }
      return "";
    }
    function bot(actor, preferPrank) {
      const visit = visits.get(actor);
      if (!visit || now() < visit.next) return;
      visit.next = now() + INPUT_INTERVAL;
      if (visit.stage === "prepare") {
        input(actor, { type: "press", job: visit.id, control: visit.mark.puzzle.next() });
      } else if (visit.stage === "choose") {
        const options = job(actor).choices;
        if (options.length) input(actor, preferPrank && options.length > 1 ? options[1] : options[0]);
      }
    }

    function resumeSignoffs() {
      for (const [saved, helper] of pending) {
        saved.pending = false;
        saved.ready = true;
        commit(saved, helper, "queued");
      }
      pending.clear();
      return finish();
    }
    function resolve(visit) {
      const { actor, mark, choice } = visit;
      const { label } = mark.station;
      if (visit.stage === "setting") {
        mark.prepared = true;
        mark.puzzle = null;
        for (const other of visits.values()) {
          if (other.mark !== mark || other.stage !== "setting") continue;
          stage(other, "choose");
          other.next = now() + INSPECTION;
        }
        return false;
      }
      if (visit.stage === "restore") {
        const repair = current.option.repair;
        current = null;
        release(visit, `${repair} · sign-offs resumed.`, "repair");
        commit(mark, actor, "restore");
        return resumeSignoffs();
      }
      if (visit.stage === "counter") {
        const prevented = !mark.mess;
        const wasReady = mark.ready;
        if (!prevented && card(mark).footprint) moveCart(false);
        current = null;
        mark.mess = null;
        mark.ready = true;
        release(visit, `${label} · ${prevented ? "prevented damage" : "repaired"}.`, "repair");
        commit(mark, actor, "repair", prevented, wasReady);
        return resumeSignoffs();
      }
      if (choice === "prank") {
        current.stage = "tell";
        current.until = now() + PREVENT;
        availableAt = now() + REST;
        release(visit, `${card(mark).warning} · someone nearby can still intervene.`, "select");
        commit(mark, actor, "tell");
      } else if (emergency() && !mark.ready) {
        mark.pending = true;
        pending.set(mark, actor);
        release(visit, `${label} saved · signs off when the emergency clears.`, "paper");
        commit(mark, actor, "handle");
      } else if (mark.ready) {
        release(visit, `${label} checked · still ready.`, "select");
        commit(mark, actor, "handle");
      } else {
        mark.ready = true;
        release(visit, `${label} · ready for Open House.`, "work");
        commit(mark, actor, "work");
        return finish();
      }
      return false;
    }
    function advance() {
      // Bell has already resolved the deadline. A counter accepted before
      // contact owns that boundary even if its animation finishes later.
      if (plane && now() >= plane.notice.until) {
        const target = plane.target;
        plane = null;
        notice(target, "Distraction over · you can work again.");
      }
      if (current?.stage === "tell" && !current.mark.lock && now() >= current.until) {
        const { mark, actor } = current;
        const room = card(mark);
        if (room.footprint && !moveCart(true)) {
          current = null;
          commit(mark, null, "blocked");
        } else {
          current.stage = "active";
          current.until = null;
          current.emergency = Object.freeze({
            station: mark.station.id, label: room.damage, room: mark.station.room,
          });
          mark.mess = { reported: false };
          mark.ready = false;
          commit(mark, actor, "spoil");
        }
      }
      for (const visit of visits.values())
        if (visit.until !== null && now() >= visit.until && resolve(visit)) return;
    }
    return Object.freeze({ actions, start, input, advance, job, busy: (actor) => visits.has(actor),
      effect, canReport, consume, bot, wait, canPrank, preparationEstimate,
      planeActions, interrupt, distraction, clear, emergency, sabotages, sabotage });
  }
  return Object.freeze({ open, register, card });
})();
