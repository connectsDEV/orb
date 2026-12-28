globalThis.Bell = (() => {
  "use strict";

  const { rooms, seats, spawn, stations, roomAt, you: YOU, clock } = Campus;
  const roomNames = Object.fromEntries(rooms.map(({ id, name }) => [id, name]));
  const hall = rooms.at(-1);
  const tasks = stations.filter((station) => station.kind !== "bell");
  const bell = stations.find((station) => station.kind === "bell");
  const IDS = seats.flatMap((seat, id) => (seat ? [id] : []));
  const PUPIL_IDS = IDS.filter((id) => id !== YOU);
  const WORK_STARTS = [10, 16, 22, 28, 34, 40];
  const SIGHT = 485;
  const DETAIL = 250;
  const DARK_SIGHT = 155;
  const REACH = 82;
  const REMOTE_INTERVAL = 40;
  const LATE_GAME_WINDOW = 5;
  const FIRST_BELL = 12;
  const BELL_REST = 20;
  const GUEST_SEAT = 1;
  const GUEST_TIMEOUT_MS = 20_000;
  const HUMAN_SPEED = 205;
  const EMPTY = Object.freeze([]);
  const RING = Object.freeze([
    Object.freeze({ type: "ring", station: bell.id, label: "Ring the meeting bell" }),
  ]);
  const study = [
    null,
    { speed: 174, confidence: 0.66, caution: 0.74, patrol: "lab" },
    { speed: 190, confidence: 0.8, caution: 0.45, patrol: "art" },
    { speed: 193, confidence: 0.91, caution: 0.55, patrol: "garden" },
    null,
    { speed: 184, confidence: 0.71, caution: 0.63, patrol: "music" },
    { speed: 181, confidence: 0.82, caution: 0.51, patrol: "library" },
    { speed: 167, confidence: 0.62, caution: 0.69, patrol: "lab" },
  ];
  const roomOf = (actor) => roomAt(actor.x, actor.y).id;
  const nameOf = (id) => seats[id].name;
  const classmate = (id) => (id === YOU ? "the raccoon" : nameOf(id));
  const original = (fact) => fact.original ?? fact;
  const before = (a, b) => Math.floor(a) < Math.floor(b);
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const latest = (list, matches) => list.findLast(matches);
  const humanPoint = (target) => (target ? nameOf(target) : "Skip");
  const roomPlace = (room) => room === hall.id ? "the hall" : `the ${roomNames[room]}`;
  const locks = (locked) => Object.freeze(Object.fromEntries(IDS.map((id) => [id, locked(id)])));
  const DISCUSSING = locks(() => false);
  const VOTING = locks((id) => id !== YOU);
  const SEALED = locks(() => true);
  const WITNESS_STRENGTH = { spoil: 5, near: 4, work: 3, damage: 2, handling: 1, passing: 0 };
  let nextHearing = 0;

  function generator(seed, stream) {
    let value = (seed + stream) >>> 0;
    value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
    value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
    value = (value ^ (value >>> 16)) >>> 0 || 1;
    return () => {
      value ^= value << 13;
      value ^= value >>> 17;
      value ^= value << 5;
      return (value >>> 0) / 4294967296;
    };
  }

  function shuffle(list, random) {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  function open({ side, seconds, seed, guestSeat = null }) {
    if (guestSeat !== null && guestSeat !== GUEST_SEAT)
      throw new RangeError("Only Rue's seat can be offered to a guest.");
    // Giving each concern a different stream keeps the hidden deal out of public ordering.
    const role = generator(seed, 1);
    const npcPrankster = PUPIL_IDS[Math.floor(role() * PUPIL_IDS.length)];
    const prankster =
      side === "prank" || (side === "surprise" && role() < 0.5) ? YOU : npcPrankster;
    const userSide = prankster === YOU ? "prank" : "class";
    const prepared = tasks[Math.floor(generator(seed, 2)() * tasks.length)];
    const starts = shuffle(WORK_STARTS, generator(seed, 3));
    const startById = Object.fromEntries(PUPIL_IDS.map((id, index) => [id, starts[index]]));
    const arrivalOrder = shuffle(PUPIL_IDS, generator(seed, 4));
    const discussionRandom = generator(seed, 5);
    const sabotageRandom = generator(seed, 6);
    const marks = new Map(
      stations.map((station) => [
        station.id,
        {
          station,
          ready: station === prepared,
          mess: null,
        },
      ]),
    );
    const people = seats.map(
      (seat, id) =>
        seat && {
          id,
          ...spawn[id],
          room: roomOf(spawn[id]),
          dx: 0,
          dy: 1,
          walk: 0,
          walking: false,
          mood: "idle",
          route: [],
          goal: null,
          lookAt: 0,
          thinkAt: 0,
          start: startById[id],
          notes: [],
          seen: [],
          hallSeen: [],
          known: { [prepared.id]: { ready: true, damaged: false } },
          visits: [{ room: roomOf(spawn[id]), time: 0, move: 0 }],
          random: generator(seed, 16 + id),
          ballotRandom: generator(seed, 32 + id),
        },
    );
    const ground = Walk.open();
    const library = marks.get("shelf");
    const { footprint } = Workshop.card(library);
    const cart = { x: footprint.x + footprint.w / 2, y: footprint.y + footprint.h / 2, room: "library" };
    let obstructed = false;
    let desk;
    function visible(a, b, range = SIGHT) {
      if (a.room !== b.room) return false;
      const obstacle = obstructed && b === library.station;
      if (range > DARK_SIGHT && desk?.emergency()?.system === "lights") range = DARK_SIGHT;
      return ground.sight(a, obstacle ? cart : b, range, obstacle);
    }
    let tapGoal;
    const clearGround = Walk.open();
    const seesCart = (actor) => obstructed && visible(actor, library.station);
    function targetFor(goal, local) {
      return local && goal.x === library.station.x && goal.y === library.station.y ? cart : goal;
    }
    function pathTo(actor, goal, knownCart = false) {
      const local = knownCart || seesCart(actor);
      return (local ? ground : clearGround).path(actor, targetFor(goal, local));
    }
    function refreshRoute(actor) {
      if (actor.route.length)
        actor.route = actor === player ? pathTo(actor, tapGoal) :
          pathTo(actor, actor.goal, obstructed && actor === responder && actor.goal === library.station);
    }
    function moveCart(block) {
      if (!ground.cart(block, people.filter(Boolean))) return false;
      obstructed = block;
      for (const actor of people) {
        if (!actor) continue;
        const knew = actor.sawCart;
        actor.sawCart = seesCart(actor);
        if (knew || actor.sawCart) refreshRoute(actor);
      }
      return true;
    }
    const player = people[YOU];
    const pupils = arrivalOrder.map((id) => people[id]);
    const patrols = Object.fromEntries(
      rooms
        .filter((room) => room !== hall)
        .map((room) => {
          const station = tasks.find((task) => task.room === room.id);
          return [
            room.id,
            {
              room: room.id,
              x: station.x + (station.x < room.x + room.w / 2 ? 105 : -105),
              y: station.y + 80,
            },
          ];
        }),
    );
    const events = [];
    const log = (text) => events.push(Object.freeze({ time: elapsed, text }));
    let elapsed = 0;
    let move = 0;
    let phase = "roam";
    let ready = 0;
    let mostlyReadyAt = 0;
    let lastRemoteAt = 0;
    let publishedStations;
    let responder = null;
    const clues = [];
    let clueView = EMPTY;
    const disclosedOrigins = new WeakMap();
    const writtenFirsthand = new Set();
    let nextOrigin = 0;
    const publicEvidence = new Map();
    const supportedAlibis = new WeakMap();
    const incidentNotes = new WeakMap();
    let pendingConflict = null;
    let bellAt = FIRST_BELL;
    let guestAvailable = guestSeat !== null;
    let meeting;
    let meetingView = null;
    let hearings = EMPTY;
    let result = null;
    let message = "";
    let receipt = null;
    let nextReceipt = 0;
    let userEvidence = false;
    let routeSource;
    let routeView = EMPTY;
    let previousRouteLength = -1;
    desk = Workshop.open({
      marks,
      seed,
      prankster,
      now: () => elapsed,
      reach,
      visible,
      commit: workshopCommit,
      discover: learnStation,
      moveCart,
      finish: workshopFinish,
      notice,
    });

    function notice(actor, text, kind) {
      if (actor !== player || !active()) return;
      message = text;
      if (kind) receipt = Object.freeze({ id: ++nextReceipt, kind, text });
    }

    function active() {
      return phase === "roam" || phase === "job";
    }

    function syncJob() {
      if (active()) phase = desk.busy(player) ? "job" : "roam";
    }

    function publishStations() {
      const previousReady = ready;
      ready = 0;
      let next = null;
      for (const station of stations) {
        const state = marks.get(station.id);
        const damaged = !!state.mess;
        if (state.ready) ready++;
        const old = publishedStations?.[station.index];
        if (old?.ready === state.ready && old.damaged === damaged) continue;
        next ??= publishedStations ? publishedStations.slice() : [];
        next[station.index] = Object.freeze({ ...station, ready: state.ready, damaged });
      }
      if (ready >= 3 && previousReady < 3) mostlyReadyAt = elapsed;
      if (next) publishedStations = Object.freeze(next);
    }
    publishStations();
    log(`${prepared.label} began the round ready.`);

    function roomChanged(actor) {
      const room = roomOf(actor);
      if (room === actor.room) return;
      actor.room = room;
      const purpose = actor.goal?.room === room ? actor.purpose : null;
      actor.visits.push({ room, time: elapsed, move: ++move, purpose });
    }

    function disclosure(section, fact) {
      if (!fact) return { section, station: null, source: null, seenAt: null, origin: null };
      const sighting = original(fact);
      let origin = disclosedOrigins.get(sighting);
      if (origin === undefined) {
        // Number slips only as they are shared with this seat. Private bot
        // observations and history never create gaps or reserve numbers.
        origin = `Slip ${++nextOrigin}`;
        disclosedOrigins.set(sighting, origin);
      }
      const { station, source, seenAt } = sighting;
      return { section, station, source, seenAt, origin };
    }

    function clue(text, seat, details) {
      if (details.section === "firsthand") {
        if (writtenFirsthand.has(details.origin)) return;
        writtenFirsthand.add(details.origin);
      }
      clues.push(Object.freeze({ time: elapsed, text, seat, ...details }));
    }

    function observe(observer, kind, station, subject = null) {
      const room = subject === null ? marks.get(station).station.room : people[subject].room;
      return { kind, station, subject, source: observer.id, seenAt: elapsed, move, room };
    }

    function remember(observer, fact) {
      observer.notes.push(fact);
      const { kind, subject, station, seenAt, foundAt } = fact;
      if (observer !== player) return;
      const label = marks.get(station).station.label;
      let text;
      if (kind === "handling") {
        text = `${nameOf(subject)} ${Workshop.card(marks.get(station)).handled} at ${label}. You couldn’t see the details.`;
      } else if (kind === "spoil") {
        text = `You saw ${nameOf(subject)} ${Workshop.card(marks.get(station)).attempt} ${label}.`;
      } else if (kind === "near") {
        const at = clock(seenAt);
        const found = clock(foundAt);
        text = before(seenAt, foundAt)
          ? `You saw ${nameOf(subject)} near ${label} at ${at}, before you spotted the mess at ${found}. You didn't see them make it.`
          : `You saw ${nameOf(subject)} near ${label} at ${at}, the same second you spotted the mess. You didn't see them make it.`;
      } else if (kind === "damage") {
        text = `You found a mess at ${label}: ${Workshop.card(marks.get(station)).damage}. That doesn't show who caused it.`;
      } else {
        text = `You saw ${nameOf(subject)} get ${label} ready.`;
      }
      clue(text, subject, disclosure("firsthand", fact));
      if (kind !== "work" && kind !== "handling") userEvidence = true;
    }

    function trackNearby(observer, station) {
      const subject = obstructed && station === library.station ? cart : station;
      for (const other of people) {
        if (
          !other || other === observer ||
          distance(other, subject) > 185 || !visible(observer, other)
        )
          continue;
        const prior = latest(
          observer.seen,
          (item) => item.subject === other.id && item.station === station.id,
        );
        if (!prior || elapsed - prior.seenAt > 3) {
          observer.seen.push(observe(observer, "passing", station.id, other.id));
        }
      }
    }

    function learnStation(observer, mark) {
      const { station, mess } = mark;
      if (!visible(observer, station)) return;
      const effect = mess && desk.effect(observer, mark);
      const damaged = effect?.stage === "active";
      const previous = observer.known[station.id];
      if (!previous || previous.ready !== mark.ready || previous.damaged !== damaged)
        observer.known[station.id] = { ready: mark.ready, damaged };
      if (!damaged) return;
      const notes = incidentNotes.get(mark);
      if (notes.get(observer)?.damage) return;
      // A confirmation, a step into sight and a local report all cross the
      // same discovery boundary. Presence at that instant isn't an accusation.
      trackNearby(observer, station);

      // The event belongs to the referee. Each pupil's separate action token
      // authorizes a counter or report, not cross-witness comparison.
      const fact = { ...observe(observer, "damage", station.id), incident: notes };
      notes.set(observer, { damage: fact });
      remember(observer, fact);
      // Presence is a separate sighting, with its own time and provenance.
      for (const subject of IDS) {
        const track = latest(
          observer.seen,
          (item) =>
            item.subject === subject &&
            item.station === station.id &&
            elapsed - item.seenAt < 7,
        );
        if (track) remember(observer, {
          ...track, kind: "near", original: track, foundAt: elapsed, incident: notes,
        });
      }
    }

    function keepRecent(sightings) {
      const firstRecent = sightings.findIndex((item) => elapsed - item.seenAt <= 30);
      if (firstRecent < 0) sightings.length = 0;
      else if (firstRecent) sightings.splice(0, firstRecent);
    }

    function look(actor) {
      actor.watching = null;
      keepRecent(actor.seen);
      // A hall sighting is not a visit to the meeting bell. The human must
      // elect to share it; questioning someone else never publishes it.
      keepRecent(actor.hallSeen);
      if (actor.room === hall.id)
        for (const other of people) {
          if (other && other !== actor && visible(actor, other))
            actor.hallSeen.push(observe(actor, "passing", null, other.id));
        }
      for (const station of tasks) {
        if (!visible(actor, station)) continue;
        actor.watching = actor.room;
        trackNearby(actor, station);
        learnStation(actor, marks.get(station.id));
      }
    }

    function workshopCommit(mark, worker, kind, prevented, wasReady) {
      const { station } = mark;
      // The event log is only published after the result. Active seats learn
      // from the local observations below, never from the referee's account.
      if (kind === "lights" || kind === "alarm") {
        log(`${nameOf(worker.id)} · ${kind === "lights" ? "Lights out" : "False fire alarm"}.`);
        return;
      }
      if (kind === "restore") {
        log(`${nameOf(worker.id)} ${station === bell ? "reset the fire alarm" : "restored power"}.`);
        return;
      }
      if (kind === "handle" || kind === "tell" || kind === "work") {
        log(`${nameOf(worker.id)} ${Workshop.card(mark).handled} at ${station.label}.`);
        for (const observer of people) {
          if (!observer || observer === worker || !visible(observer, station) || !visible(observer, worker))
            continue;
          if (!visible(observer, station, DETAIL) || !visible(observer, worker, DETAIL))
            remember(observer, observe(observer, "handling", station.id, worker.id));
        }
      }
      if (kind === "handle" || kind === "tell") {
        if (kind === "tell") {
          (worker.attempts ??= []).push({ station: station.id, seenAt: elapsed });
          log(`${nameOf(worker.id)} · ${Workshop.card(mark).prank} at ${station.label}.`);
          const notes = new Map();
          incidentNotes.set(mark, notes);
          for (const observer of people)
            if (
              observer && observer !== worker &&
              visible(observer, station, DETAIL) && visible(observer, worker, DETAIL)
            ) {
              remember(observer, { ...observe(observer, "spoil", station.id, worker.id), incident: notes });
            }
        }
        return;
      }

      if (kind === "blocked") {
        incidentNotes.delete(mark);
        log("The aisle was occupied. The cart stayed parked.");
        if (visible(player, station)) notice(player, "A pupil is in the aisle. The cart stayed parked.");
        return;
      }
      if (kind === "repair") incidentNotes.delete(mark);
      publishStations();
      if (kind === "work" || kind === "queued")
        log(`${nameOf(worker.id)} finished the ${station.label.toLowerCase()} project.`);
      else if (kind === "repair")
        log(`${nameOf(worker.id)} ${prevented ? "secured" : "repaired"} ${station.label}.`);
      else if (kind === "spoil")
        log(`${nameOf(worker.id)} messed up ${station.label}.`);

      // A deferred sign-off settled at the desk. Nobody handled it here again.
      if (kind === "queued") return;
      const earned = kind === "work" || (kind === "repair" && !wasReady);
      for (const observer of people) {
        if (!observer || !visible(observer, station)) continue;
        learnStation(observer, mark);
        if (earned && observer !== worker && visible(observer, worker, DETAIL))
          remember(observer, observe(observer, "work", station.id, worker.id));
      }
    }

    function workshopFinish() {
      if (!active()) return true;
      if (ready !== tasks.length || desk.emergency()) return false;
      finish("class", "All five stations are ready for Open House.");
      return true;
    }

    function bellWait() {
      return Math.max(
        0,
        bellAt - elapsed - (bellAt === FIRST_BELL && userEvidence ? FIRST_BELL : 0),
      );
    }

    function ringRefusal(actor, mark) {
      if (!mark || mark.station !== bell) return "Use the bell in Assembly hall to call the class.";
      if (!reach(actor, bell)) return `Move closer to ${bell.label}.`;
      if (bellWait()) return "The meeting bell is not available yet.";
      return "";
    }

    function reach(actor, station) {
      return visible(actor, station, REACH);
    }

    function nearest(actor, candidates, isStation, knownCart = false) {
      let best = null;
      let length = Infinity;
      const local = knownCart || seesCart(actor);
      for (const goal of candidates) {
        const target = targetFor(goal, local);
        if (distance(actor, target) >= length) continue;
        const route = (local ? ground : clearGround).path(actor, target);
        const end = route.at(-1) ?? actor;
        if (distance(end, target) > (isStation ? REACH : REACH * 1.5)) continue;
        let total = 0;
        let from = actor;
        for (const point of route) {
          total += distance(from, point);
          from = point;
        }
        if (total < length) {
          best = { goal, route, length: total };
          length = total;
        }
      }
      return best;
    }

    function setGoal(actor, destination, mode) {
      actor.goal = destination.goal;
      actor.route = destination.route;
      actor.intent = mode;
      // Even a visit meant as cover has the same ordinary reason to be
      // there: inspect ready work or do the shared preparation.
      actor.purpose = mode === "prank"
        ? actor.known[destination.goal.id]?.ready ? "check" : "work"
        : mode;
    }

    function patrol(actor) {
      const profile = study[actor.id];
      const primary = patrols[profile.patrol];
      const alternatives = Object.values(patrols).filter(
        (point) => point.room !== actor.room && point !== primary,
      );
      const preferred =
        actor.visits.length < 3 && primary.room !== actor.room
          ? nearest(actor, [primary], false)
          : null;
      const choice = preferred ?? nearest(actor, alternatives, false);
      if (choice) setGoal(actor, choice, "patrol");
    }

    function observedWorker(actor, station) {
      return people.some(
        (other) =>
          other &&
          other !== actor &&
          other.mood === "working" &&
          reach(other, station) &&
          visible(actor, other),
      );
    }

    function witnessNearby(actor, station) {
      return people.some(
        (other) =>
          other && other !== actor && visible(actor, other, DETAIL + 35) && visible(other, station),
      );
    }

    function availableToVisit(actor, station) {
      return actor.avoiding !== station || elapsed >= actor.avoidUntil;
    }

    function tryRemoteDelay(actor) {
      if (ready < 3 || elapsed - mostlyReadyAt < LATE_GAME_WINDOW ||
          elapsed - lastRemoteAt < REMOTE_INTERVAL ||
          !tasks.some((station) => station !== prepared && actor.known[station.id]?.ready))
        return false;
      const offers = desk.sabotages(actor);
      if (!offers.length || desk.sabotage(actor, offers[Math.floor(sabotageRandom() * offers.length)]))
        return false;
      lastRemoteAt = elapsed;
      return true;
    }

    function chooseGoal(actor, emergency) {
      const { start } = actor;
      const canPrank = elapsed >= start && desk.canPrank(actor);
      // At a fresh decision, prefer a school-wide delay once the class is
      // closing in and this pupil has seen at least one project get done.
      if (canPrank && tryRemoteDelay(actor)) return;
      if (canPrank || (elapsed >= 8 && actor.random() < (elapsed < start ? 0.32 : 0.12))) {
        const checks = tasks.filter(
          (station) =>
            actor.known[station.id]?.ready &&
            station.id !== emergency?.station &&
            availableToVisit(actor, station) &&
            !observedWorker(actor, station),
        );
        const check = nearest(actor, checks, true);
        if (check) {
          if (canPrank) {
            // An unfinished project needs a quiet approach and preparation.
            // Compare its travel plus exposure with crossing school for a check.
            const local = nearest(actor, tasks.filter((s) =>
              !actor.known[s.id]?.ready && !actor.known[s.id]?.damaged &&
              visible(actor, s) && availableToVisit(actor, s) && !observedWorker(actor, s) &&
              !witnessNearby(actor, s)), true);
            if (local) {
              const mark = marks.get(local.goal.id);
              const exposure = desk.preparationEstimate(actor, mark) / Workshop.card(mark).policy.risk;
              if (local.length + study[actor.id].speed * exposure < check.length) {
                setGoal(actor, local, "prank");
                return;
              }
            }
          }
          setGoal(actor, check, canPrank ? "prank" : "check");
          return;
        }
      }
      if (elapsed >= start) {
        const candidates = tasks.filter((station) => {
          const known = actor.known[station.id];
          return !known?.ready && station.id !== emergency?.station &&
            availableToVisit(actor, station) && !observedWorker(actor, station);
        });
        const worksite = nearest(actor, candidates, true);
        if (worksite) {
          setGoal(actor, worksite, canPrank && actor.random() < 0.45 ? "prank" : "work");
          return;
        }
      }
      patrol(actor);
    }

    function tryProject(actor, mark, effect = desk.effect(actor, mark)) {
      // Only the assigned responder follows the announcement. Local tells
      // remain an opportunity for whoever is close enough to intervene.
      if (effect && (actor.id === prankster || (effect.stage === "active" && actor !== responder)))
        return false;
      const policy = Workshop.card(mark).policy;
      if (effect?.stage === "tell" && study[actor.id].caution > policy.counter) return false;
      if (
        effect?.stage === "active" &&
        elapsed >= bellAt &&
        desk.canReport(actor, mark) &&
        actor.random() > 1 - policy.report &&
        !report(actor, mark, effect.id)
      ) return true;

      const available = desk.actions(actor, mark);
      const action = available.find(({ type }) => type === "counter") ??
        available.find(({ type }) => type === "work");
      if (!action || desk.start(actor, mark, action)) return false;
      actor.preferPrank = action.type === "work" && actor.intent === "prank";
      actor.acceptsWitness = actor.preferPrank && actor.random() < policy.risk;
      actor.avoiding = mark.station;
      actor.avoidUntil = elapsed + 9;
      return true;
    }

    function arrive(actor) {
      const station = actor.goal;
      if (actor.intent !== "patrol" && reach(actor, station)) {
        const mark = marks.get(station.id);
        learnStation(actor, mark);
        if (tryProject(actor, mark)) return;
        actor.avoiding = station;
        actor.avoidUntil = elapsed + 9;
      }
      actor.goal = null;
      actor.thinkAt = elapsed + 0.8;
    }

    function assignResponder(emergency) {
      if (!emergency) {
        if (responder?.intent === "investigate") {
          responder.goal = null;
          responder.route = [];
          responder.intent = null;
          responder.walking = false;
        }
        responder = null;
        return;
      }
      if (responder) return;
      const station = marks.get(emergency.station).station;
      const candidates = [station];
      let best = null;
      let eta = Infinity;
      for (const actor of pupils) {
        if (actor.id === prankster) continue;
        const job = desk.job(actor);
        if (job?.stage === "handling" || job?.stage === "counter" || job?.stage === "restore") continue;
        const destination = reach(actor, station)
          ? { goal: station, route: [], length: 0 }
          : nearest(actor, candidates, true, station === library.station);
        if (!destination) continue;
        const end = destination.route.at(-1);
        if (end && !reach({ ...end, room: roomOf(end) }, station)) continue;
        const travel = destination.length / study[actor.id].speed;
        if (travel >= eta) continue;
        eta = travel;
        best = { actor, job, destination };
      }
      if (!best) return;
      const { actor, job, destination } = best;
      if (job && desk.input(actor, { type: "cancel", job: job.id })) return;
      responder = actor;
      setGoal(actor, destination, "investigate");
    }

    function throwPlane(actor, action) {
      const refusal = desk.interrupt(actor, people, action);
      if (!refusal) log(`${nameOf(actor.id)} distracted ${nameOf(action.target)} with a paper plane.`);
      return refusal;
    }

    function movePupil(actor, dt, emergency) {
      const job = desk.job(actor);
      if (job) {
        if (job.stage === "choose" && !job.choices.length) return;
        // A watched pupil can sign off on the same preparation instead.
        // On a ready project the ordinary check leaves everything alone.
        const preferPrank = actor.preferPrank && job.stage === "choose" &&
          job.choices.some(({ choice }) => choice === "prank") &&
          (actor.acceptsWitness || !witnessNearby(actor, marks.get(job.station).station));
        desk.bot(actor, preferPrank);
        return;
      }
      const distraction = desk.distraction(actor);
      if (distraction) {
        if (actor.clearing !== distraction.id) {
          actor.clearing = distraction.id;
          actor.clearAt = distraction.until - 3 + actor.random() * 2;
        }
        if (elapsed >= actor.clearAt) desk.clear(actor, distraction.id);
      }
      if (actor === responder) {
        const mark = marks.get(emergency.station);
        if (!reach(actor, mark.station) && actor.route.length) {
          ground.follow(actor, actor.route, dt * study[actor.id].speed);
          roomChanged(actor);
        }
        if (reach(actor, mark.station)) {
          actor.walking = false;
          if (emergency.system) {
            const restore = desk.actions(actor, mark).find(({ type }) => type === "restore");
            if (restore) desk.start(actor, mark, restore);
          } else tryProject(actor, mark);
        } else if (!actor.route.length) {
          // A later change to the approach may make a different pupil faster.
          actor.goal = null;
          actor.intent = null;
          responder = null;
        }
        return;
      }
      if (elapsed >= actor.thinkAt) {
        // A warning in reach is a real opportunity to intervene, even en route.
        const local = actor.id !== prankster && tasks.find((station) => reach(actor, station));
        if (local) {
          const mark = marks.get(local.id);
          const effect = desk.effect(actor, mark);
          if (effect?.stage === "tell" && tryProject(actor, mark, effect)) return;
        }
        // A quiet final check in reach is a better chance to disrupt the school.
        if (actor.id === prankster && elapsed >= actor.start && desk.canPrank(actor) &&
            !(actor.intent === "prank" && actor.goal && reach(actor, actor.goal))) {
          const [plane] = desk.planeActions(actor, people);
          if (plane && !throwPlane(actor, plane)) return;
        }
        if (!actor.goal) {
          actor.intent = null;
          chooseGoal(actor, emergency);
        }
        actor.thinkAt = elapsed + 0.9;
      }
      if (!actor.goal) return;
      if (actor.route.length) {
        ground.follow(actor, actor.route, dt * study[actor.id].speed);
        roomChanged(actor);
      }
      if (!actor.route.length) {
        actor.walking = false;
        arrive(actor);
      }
    }

    function relevant(fact) {
      return fact.kind === "spoil" || elapsed - fact.seenAt <= 95;
    }

    function currentLead(fact) {
      return !meeting.incident || fact.incident === meeting.incident;
    }

    function assessment(actor, focus, subject, kinds) {
      const incident = meeting.incident;
      return latest(
        actor.notes,
        (note) =>
          (!focus || note.station === focus) &&
          (!subject || note.subject === subject) &&
          (!incident || note.kind === "work" || note.kind === "handling" || note.incident === incident) &&
          kinds.includes(note.kind) &&
          relevant(note),
      );
    }

    function eyewitness(actor, focus, subject = null) {
      return assessment(actor, focus, subject, ["spoil"]);
    }

    function line(seat, kind, target, text, fact = null) {
      return { seat, kind, target, text, fact };
    }

    function claim(actor, note) {
      const { id } = actor;
      const { station, subject, kind } = note;
      const label = marks.get(station).station.label;
      const time = clock(note.seenAt);
      if (kind === "spoil")
        return line(
          id,
          "direct",
          subject,
          `At ${time}, I saw ${classmate(subject)} ${Workshop.card(marks.get(station)).attempt} ${label}.`,
          note,
        );
      if (kind === "near") {
        const found = clock(note.foundAt);
        const earlier = before(note.seenAt, note.foundAt);
        return line(
          id,
          earlier ? "near" : "passing",
          subject,
          earlier
            ? `I saw ${classmate(subject)} near ${label} at ${time}, before I found the mess at ${found}. I didn't see them make it.`
            : `I saw ${classmate(subject)} near ${label} at ${time}, the same second I found the mess. I don't know when they got there.`,
          note,
        );
      }
      if (kind === "work")
        return line(
          id,
          "credit",
          subject,
          `I saw ${classmate(subject)} get ${label} ready at ${time}.`,
          note,
        );
      if (kind === "handling")
        return line(actor.id, "handling", subject,
          `At ${time}, ${classmate(subject)} ${Workshop.card(marks.get(station)).handled} at ${label}. I couldn’t see the details.`, note);
      if (kind === "passing")
        return line(
          id,
          "passing",
          subject,
          `I saw ${classmate(subject)} near ${label} at ${time}. I didn't see what they did.`,
          note,
        );
      return line(
        id,
        "damage",
        null,
        `By ${time}, ${label} was a mess: ${Workshop.card(marks.get(station)).damage}. I didn't see who caused it.`,
        note,
      );
    }

    function echo(actor, fact) {
      const { station, subject, source, seenAt } = fact;
      const label = marks.get(station).station.label;
      const reported = fact.kind === "spoil" ? `${Workshop.card(marks.get(station)).attempt} ${label}` : `near ${label}`;
      return line(
        actor.id,
        "echo",
        subject,
        `${classmate(source)} said they saw ${classmate(subject)} ${reported} at ${clock(seenAt)}. That's their sighting.`,
        fact,
      );
    }

    function whereabouts(actor, atMove) {
      // Several pupils can move during one tick at the same active time.
      // The fact's movement order keeps a later visit out of an earlier alibi.
      return latest(actor.visits, (visit) => visit.move <= atMove);
    }

    function placeClaim(actor, kind, text, { seenAt, move, station }, room) {
      return {
        ...line(actor.id, kind, kind === "account" ? null : actor.id, text),
        place: { station, seenAt, move, room, subject: actor.id },
      };
    }

    function account(actor, context, visit, kind = "account") {
      const at = clock(context.seenAt);
      const arrival = clock(visit.time);
      const place = roomPlace(visit.room);
      const text = arrival === at
        ? `I was in ${place} at ${at}.`
        : [
            "",
            `I was in ${place} at ${at}. I had arrived at ${arrival}.`,
            `Check ${place}: that's where I was at ${at}.`,
            `At ${at}? I was still in ${place}.`,
            "",
            `I can account for ${at}: I was in ${place}, where I'd arrived at ${arrival}.`,
            `I was in ${place} at ${at}. I didn't see past the doorway.`,
            `From ${arrival} through ${at}, I was in ${place}.`,
          ][actor.id];
      return placeClaim(actor, kind, text + reasonForVisit(visit), context, visit.room);
    }

    function reasonForVisit({ room, purpose }) {
      if (purpose === "work") return " I went there to help with the preparation.";
      if (purpose === "check" || purpose === "investigate") return " I went to check on the project.";
      if (purpose === "patrol") return " I stopped to see if anyone needed a hand.";
      return room === hall.id ? " I was between rooms." : "";
    }

    function answerAccusation(actor, { fact }) {
      if (!fact)
        return line(actor.id, "deny", actor.id, "I didn't make a mess. Which place and time do you mean?");
      const at = fact.seenAt;
      const visit = whereabouts(actor, fact.move);
      const station = marks.get(fact.station).station;
      if (visit.room === station.room) {
        return placeClaim(actor, "deny",
          `Yes, I was in ${roomNames[visit.room]} at ${clock(at)}. I didn't make a mess at ${station.label}.` +
            reasonForVisit(visit),
          fact, visit.room);
      }
      return account(actor, fact, visit, "alibi");
    }

    function accusationAgainst(actor, heard) {
      return latest(
        heard,
        (item) =>
          item.target === actor.id && ["direct", "near", "echo", "suspect"].includes(item.kind),
      );
    }

    function testimony(actor, heard) {
      const { focus, time } = meeting;
      const alreadySaid = (line) =>
        heard.some((item) => item.seat === line.seat && item.text === line.text);
      const challenge = accusationAgainst(actor, heard);
      if (challenge) {
        const reply = answerAccusation(actor, challenge);
        if (!alreadySaid(reply)) return reply;
      }
      const direct = eyewitness(actor, focus);
      const near = assessment(actor, focus, null, ["near"]);
      const credit = assessment(actor, focus, null, ["work"]);
      const discovery = assessment(actor, focus, null, ["damage"]);
      const handling = assessment(actor, focus, null, ["handling"]);
      for (const note of [direct, near, credit, discovery, handling]) {
        if (!note) continue;
        if (
          note.kind === "work" &&
          heard.some((item) => item.kind === "credit" && item.target === note.subject)
        )
          continue;
        if (note.kind === "damage" && heard.some((item) => item.kind === "damage")) continue;
        const reply = claim(actor, note);
        if (!alreadySaid(reply)) return reply;
      }
      const sighting = latest(
        actor.seen,
        (item) =>
          (!focus || item.station === focus) &&
          time - item.seenAt < 16 &&
          !heard.some(
            (said) => said.target === item.subject && said.fact?.station === item.station,
          ),
      );
      if (sighting) return claim(actor, sighting);
      const lead = heardLead(
        actor,
        (fact) =>
          (!focus || fact.station === focus) &&
          fact.subject !== actor.id &&
          !heard.some(
            (said) =>
              (said.seat === actor.id && said.target === fact.subject) ||
              (said.kind === "echo" && original(said.fact) === original(fact)),
          ),
      );
      if (lead) return echo(actor, lead);
      return account(actor, { seenAt: time, move: meeting.move, station: focus }, whereabouts(actor, meeting.move));
    }

    function heardLead(actor, matches) {
      let lead = null;
      for (const fact of publicEvidence.values()) {
        if (
          fact.source === actor.id ||
          (fact.kind !== "spoil" && fact.kind !== "near") ||
          !currentLead(fact) ||
          !relevant(fact) ||
          !matches(fact)
        )
          continue;
        if (!lead || fact.seenAt >= lead.seenAt) lead = fact;
      }
      return lead;
    }

    function publishMeeting(outcome = null) {
      const previous = meetingView?.id === meeting.id ? meetingView.lines : EMPTY;
      const lines = previous.length === meeting.lines.length
        ? previous
        : Object.freeze(meeting.lines.map(({ disclosed }) => disclosed));
      meetingView = Object.freeze({
        id: meeting.id,
        ...(meeting.guest ? { revision: ++meeting.guest.revision } : {}),
        ...(phase === "guest" ? { deadlineMs: meeting.guest.deadlineMs } : {}),
        caller: meeting.caller,
        reason: meeting.reason,
        room: meeting.room,
        time: meeting.time,
        chosen: meeting.points !== null,
        questioned: meeting.questioned,
        claims: meeting.claims,
        lines,
        participation: outcome ? SEALED : meeting.points ? VOTING : DISCUSSING,
        outcome,
      });
    }

    function addLine(item) {
      const { seat, text, target, kind, fact, place, context, replyingTo = null } = item;
      const section = fact
        ? (fact.source === YOU && seat === YOU ? "firsthand" : "reported")
        : (kind === "suspect" || kind === "defend" ? "inferred" : "meeting");
      const details = disclosure(section, fact);
      const location = place ?? context;
      if (!fact && location) {
        details.station = location.station ?? null;
        details.seenAt = location.seenAt;
      }
      const room = place?.room ?? fact?.room ?? context?.room ?? null;
      item.disclosed = Object.freeze({ seat, text, target, kind, ...details, room, replyingTo });
      meeting.lines.push(item);
      if (fact && kind !== "echo" && kind !== "qualify") {
        const sighting = original(fact);
        const former = publicEvidence.get(sighting);
        if (!former || (former.kind !== "near" && fact.kind === "near"))
          publicEvidence.set(sighting, fact);
      }
      const attributed = `${nameOf(seat)}: ${text}`;
      log(attributed);
      if (section !== "meeting" || kind === "account" || kind === "alibi" || kind === "deny" || kind === "conflict")
        clue(section === "firsthand" ? text : attributed, target, details);
    }

    function beginMeeting(caller, reason, focus, opening = null, incident = null) {
      phase = "meeting";
      player.route = [];
      const order = shuffle(pupils, discussionRandom);
      if (caller !== player) {
        order.splice(order.indexOf(caller), 1);
        order.unshift(caller);
      }
      meeting = {
        id: ++nextHearing,
        caller: caller.id,
        reason,
        room: focus ? marks.get(focus).station.room : bell.room,
        focus,
        incident,
        time: elapsed,
        move,
        order,
        lines: [],
        claims: EMPTY,
        questioned: false,
        points: null,
        guest: guestAvailable ? { revision: 0, submissionId: null } : null,
      };
      message = "";
      receipt = null;
      for (const actor of people) if (actor) actor.walking = false;
      log(`${nameOf(caller.id)} called the class: ${reason}`);
      if (opening) addLine(opening);
      for (const actor of order) {
        if (actor.id !== opening?.seat) addLine(testimony(actor, meeting.lines));
      }
      if (pendingConflict) {
        addLine(pendingConflict);
        pendingConflict = null;
      }
      meeting.claims = Object.freeze(meeting.lines.flatMap((item, index) =>
        item.seat !== YOU && (item.fact || item.place) ? [index] : [],
      ));
      publishMeeting();
    }

    function report(actor, mark, incident) {
      if (!mark || mark.station === bell) return "There is no fresh mess to report.";
      if (!reach(actor, mark.station)) return `Move closer to ${mark.station.label}.`;
      if (bellWait()) return "Wait until the class can meet again.";
      if (!desk.consume(actor, mark, incident)) return "There is no fresh mess to report.";
      const { id, label } = mark.station;
      // The report does not make the caller a witness to the act.
      const notes = incidentNotes.get(mark);
      const opening = actor === player ? null : claim(actor, notes.get(actor).damage);
      beginMeeting(actor, `${Workshop.card(mark).damage} at ${label}.`, id, opening, notes);
      return "";
    }

    function qualify(item, context) {
      const { fact, seat, kind } = item;
      const at = clock(context.seenAt);
      let text;
      if (kind === "echo") {
        return line(seat, "echo", fact.subject,
          `That account for ${at} is ${classmate(fact.source)}'s, not mine. I can't vouch for the details.`, fact);
      }
      if (!fact) {
        const ownVisit = whereabouts(people[seat], context.move);
        const nextVisit = people[seat].visits.find((visit) => visit.move > context.move);
        text = nextVisit
          ? `At ${at} I hadn't left ${roomPlace(ownVisit.room)} yet. I went to ${roomPlace(nextVisit.room)} at ${clock(nextVisit.time)}.`
          : `I was already in ${roomPlace(ownVisit.room)} at ${at}, and I stayed there until the bell. That only accounts for me.`;
      } else {
        const station = marks.get(fact.station).station;
        const who = fact.subject === null ? "" : classmate(fact.subject);
        switch (fact.kind) {
          case "spoil":
            text = `I saw what ${who} tried at ${at}, not whether it stayed that way. Someone else might have fixed it.`;
            break;
          case "near":
            text = `The sighting was at ${at}; I spotted the mess at ${clock(fact.foundAt)}. The sighting doesn't tell me when the mess started.`;
            break;
          case "work":
            text = `I'm only vouching for ${who}'s work at ${at}, not what they did before or afterward.`;
            break;
          case "damage":
            text = `That's when I noticed the mess at ${station.label}, not when it happened. I can't name anyone from that alone.`;
            break;
          default:
            text = `I can place ${who} near ${station.label} at ${at}, but I couldn't tell what they were doing.`;
        }
      }
      return line(seat, "qualify", item.target, text, fact);
    }

    function disputedAccount(actor, fact) {
      const { station, seenAt, move, kind } = fact;
      const actual = whereabouts(actor, move);
      const label = marks.get(station).station.label;
      const at = clock(seenAt);
      const attempt = actor.attempts?.some((item) =>
        item.station === station && Math.abs(item.seenAt - seenAt) <= 7,
      );
      // A bluff changes the claimed visit, not how a pupil answers.
      const cover = attempt && latest(actor.visits, (visit) =>
        visit.move < actual.move && visit.room !== actual.room,
      );
      const room = cover ? cover.room : actual.room;
      const denial = kind === "spoil" && room === fact.room;
      const text = `At ${at} I was in ${roomPlace(room)}. ` +
        (kind === "spoil" ? `I didn't cause trouble at ${label}.` : "That doesn't say when the mess happened.") +
        reasonForVisit(cover || actual);
      return { ...placeClaim(actor, "alibi", text, fact, room), deniesAttempt: denial };
    }

    function independentWitness(item, context) {
      const { station, subject, seenAt, move, incident } = context;
      let witness = null;
      let strength = -1;
      let distanceInTime = Infinity;
      function consider(note) {
        const gap = Math.abs(note.seenAt - seenAt);
        if (gap > 7 || publicEvidence.has(original(note))) return;
        if (subject !== null && note.subject !== subject) return;
        // An account of whereabouts can be challenged from another room
        // only by a sighting from the same movement state.
        if (note.station !== station && (!item.place || note.move !== move)) return;
        if (incident && note.incident && incident !== note.incident) return;
        const weight = WITNESS_STRENGTH[note.kind];
        if (weight > strength || (weight === strength && gap < distanceInTime)) {
          witness = note;
          strength = weight;
          distanceInTime = gap;
        }
      }
      for (const actor of meeting.order) {
        if (actor.id === item.seat || actor.id === subject || actor.id === item.fact?.source) continue;
        for (const note of actor.notes) consider(note);
        for (const note of actor.seen) consider(note);
      }
      return witness;
    }

    function discoveryAlibi(fact, defending = false) {
      if (fact.kind !== "near" || !before(fact.seenAt, fact.foundAt)) return null;
      let witness = null;
      let closest = 1.5;
      function consider(note) {
        if (note.subject !== fact.subject || note.source === fact.source || note.room === fact.room ||
            note.seenAt <= fact.seenAt || !["passing", "work", "handling"].includes(note.kind))
          return;
        const gap = Math.abs(note.seenAt - fact.foundAt);
        if (gap < closest) {
          witness = note;
          closest = gap;
        }
      }
      if (!defending) for (const note of publicEvidence.values()) consider(note);
      for (const actor of defending ? [player] : meeting.order) {
        for (const note of actor.notes) consider(note);
        for (const note of actor.seen) consider(note);
        for (const note of actor.hallSeen) consider(note);
      }
      if (!witness) return null;
      const { source, subject, seenAt, room } = witness;
      const echo = source === YOU && !defending;
      const speaker = echo ? meeting.order.find(({ id }) => id !== subject).id : source;
      const sighting = echo ? `${nameOf(YOU)} said they saw` : "I saw";
      const text = `${sighting} ${classmate(subject)} in ${roomPlace(room)} at ${clock(seenAt)}. ` +
        `${classmate(fact.source)} noticed the mess at ${clock(fact.foundAt)}. ` +
        "That puts them somewhere else around the discovery, but doesn't tell me what they did earlier.";
      let supported = supportedAlibis.get(fact.incident);
      if (!supported) supportedAlibis.set(fact.incident, supported = new Set());
      supported.add(subject);
      return line(speaker, "alibi", subject, text, witness);
    }

    function bookConflict(witness, account, replyingTo) {
      const { seenAt, station, room, subject, move } = witness;
      const place = account.place;
      const where = place.move === move && place.room !== room;
      const deed = witness.kind === "spoil" && account.deniesAttempt &&
        place.station === station && place.seenAt === seenAt;
      if (!where && !deed) return;
      const who = nameOf(subject);
      const project = marks.get(station).station.label;
      const at = clock(seenAt);
      const text = where
        ? `About ${project} at ${at}: my sighting put ${who} in ${roomPlace(room)}. ${who} said ${roomPlace(place.room)}. Those accounts still disagree.`
        : `About ${project} at ${at}: I said I saw what ${who} tried; ${who} denied it. We left those accounts unresolved.`;
      pendingConflict = { ...line(witness.source, "conflict", subject, text), context: witness, replyingTo };
    }

    function question(index) {
      const item = meeting.lines[index];
      const context = item.fact ?? item.place;
      const { station, seenAt, subject } = context;
      const replyingTo = Object.freeze({ hearing: meeting.id, claim: index });
      const place = station ? marks.get(station).station.label : roomPlace(context.room);
      const address = subject !== null && subject !== item.seat ? ` about ${classmate(subject)}` : "";
      const prompt = `${nameOf(item.seat)}, thinking back to ${place} at ${clock(seenAt)}, what do you actually know${address}?`;
      const addReply = (reply) => addLine({ ...reply, context, replyingTo });
      addReply(line(YOU, "question", item.seat, prompt));
      addReply(qualify(item, context));

      if (item.fact && subject !== null && subject !== YOU && ["spoil", "near", "passing", "handling"].includes(item.fact.kind)) {
        const account = disputedAccount(people[subject], item.fact);
        addReply(account);
        bookConflict(item.fact, account, replyingTo);
      }

      const witness = independentWitness(item, context);
      if (witness) {
        addReply(claim(people[witness.source], witness));
        if (item.place) bookConflict(witness, item, replyingTo);
      } else if (item.fact && ["spoil", "near"].includes(item.fact.kind)) {
        const alibi = discoveryAlibi(item.fact);
        if (alibi) addReply(alibi);
        else {
          const repeater = meeting.order.find(({ id }) => id !== subject && id !== item.seat && id !== item.fact.source);
          if (repeater)
            addReply(line(repeater.id, "echo", subject,
              `I only have ${classmate(item.fact.source)}'s account of ${clock(seenAt)}. That isn't a second sighting.`, item.fact));
        }
      }
      meeting.questioned = true;
      publishMeeting();
    }

    function speak(kind, target) {
      const who = target ? nameOf(target) : "";
      const { focus, time } = meeting;
      let statement;
      if (kind === "accuse") {
        const first = eyewitness(player, focus, target) ??
          assessment(player, focus, target, ["handling"]) ??
          assessment(player, focus, target, ["near"]) ??
          latest(
            player.seen,
            (visit) =>
              visit.subject === target &&
              (!focus || visit.station === focus) &&
              time - visit.seenAt < 18,
          );
        const heard = !first && heardLead(player, (fact) => fact.subject === target);
        statement = first ? claim(player, first) : heard ? echo(player, heard) :
          line(YOU, "suspect", target, `I suspect ${who}, but I don't have a clear sighting.`);
      } else if (kind === "defend") {
        const help = assessment(player, focus, target, ["work"]) ??
          assessment(player, null, target, ["work"]);
        let alibi;
        for (let i = meeting.lines.length - 1; i >= 0 && !alibi; i--) {
          const { fact } = meeting.lines[i];
          if (fact?.kind === "near" && fact.subject === target && currentLead(fact))
            alibi = discoveryAlibi(fact, true);
        }
        statement = alibi ?? (help ? claim(player, help) :
          line(YOU, "defend", target, `I don't think we've heard enough to blame ${who}.`));
      } else if (kind === "ask")
        statement = line(YOU, "ask", target, `${who}, what did you see before the meeting?`);
      else statement = line(YOU, "pass", null, `I'm listening. No statement from me.`);
      addLine(statement);

      if (target) {
        const asked = people[target];
        const alreadyAnswered = meeting.questioned && kind === "accuse" && statement.fact &&
          meeting.lines.some((item) =>
            item.seat === target && item.replyingTo?.hearing === meeting.id &&
            item.place?.station === statement.fact.station && item.place.seenAt === statement.fact.seenAt,
          );
        if (!alreadyAnswered) {
          const answer = kind === "accuse"
            ? answerAccusation(asked, statement)
            : testimony(asked, meeting.lines);
          if (kind === "ask" && meeting.incident) {
            const history = latest(asked.notes, (f) =>
              f.kind === "spoil" && f.station === focus && f.incident !== meeting.incident &&
              publicEvidence.has(original(f)));
            if (history)
              addLine(line(target, "history", history.subject,
                `Earlier, at ${clock(history.seenAt)}, I saw ${classmate(history.subject)} ` +
                `${Workshop.card(marks.get(focus)).attempt} ${marks.get(focus).station.label}. ` +
                "I can’t tell whether that caused the damage here.", history));
          }
          const repeated = meeting.lines.some((item) => item.seat === target && item.text === answer.text);
          if (!repeated) addLine(answer);
          else if (kind === "ask")
            addLine(line(target, "qualify", null, "I have nothing else I can verify. That’s all I saw."));
        }
        if (kind === "accuse" || kind === "defend") {
          const responder = meeting.order.find(
            (actor) =>
              actor.id !== target &&
              assessment(actor, focus, target, ["spoil", "work", "near"]) &&
              !meeting.lines.some((item) => item.seat === actor.id && item.target === target),
          );
          if (responder)
            addLine(
              claim(responder, assessment(responder, focus, target, ["spoil", "work", "near"])),
            );
        }
      }
      const points = Object.fromEntries(meeting.order.map((actor) => [actor.id, ballot(actor)]));
      if (meeting.guest) {
        guestAvailable = false;
        meeting.guest.baseline = points;
        meeting.guest.deadlineMs = Date.now() + GUEST_TIMEOUT_MS;
        phase = "guest";
      } else {
        meeting.points = points;
        phase = "vote";
      }
      publishMeeting();
    }

    // The room authenticates the controller; the game owns the one-shot effect.
    function tryGuestPoint(proposal) {
      if (phase !== "guest" || !proposal || typeof proposal !== "object") return false;
      const { hearing, revision, submissionId, target } = proposal;
      const guest = meeting.guest;
      if (hearing !== meeting.id || revision !== guest.revision ||
          typeof submissionId !== "string" || !submissionId)
        return false;
      // Only the host can explicitly keep the original ballot, including after expiry.
      if (target !== null &&
          (Date.now() >= guest.deadlineMs ||
            (target !== 0 && (target === GUEST_SEAT || !IDS.includes(target)))))
        return false;

      const points = guest.baseline;
      if (target !== null) points[GUEST_SEAT] = target;
      meeting.points = Object.freeze(points);
      guest.baseline = null;
      guest.submissionId = submissionId;
      phase = "sealing";
      publishMeeting();
      return true;
    }

    function guestSubmissionId(hearing) {
      return meeting && meeting.id === hearing ? meeting.guest?.submissionId ?? null : null;
    }

    function lockedPoints(hearing) {
      if (phase !== "sealing" || hearing !== meeting.id) return null;
      return Object.freeze(PUPIL_IDS.map((id) => meeting.points[id]));
    }

    function openFinalVote(hearing) {
      if (phase !== "sealing" || hearing !== meeting.id) return false;
      phase = "vote";
      publishMeeting();
      return true;
    }

    function ballot(actor) {
      const { confidence, caution } = study[actor.id];
      const scores = new Map();
      for (const target of IDS)
        if (target !== actor.id) scores.set(target, (actor.ballotRandom() - 0.5) * 0.24);
      const strongest = new Map();
      const witnessedSpoil = new Set();
      let underPressure = false;
      function weigh(source, target, weight) {
        const key = `${source}/${target}/${weight < 0}`;
        if (Math.abs(weight) > Math.abs(strongest.get(key)?.weight ?? 0))
          strongest.set(key, { target, weight });
      }
      const impliesProximity = (fact) =>
        fact.kind === "near" && currentLead(fact) && before(fact.seenAt, fact.foundAt);
      function corroboratedNear(fact) {
        for (const other of publicEvidence.values()) {
          if (other.station === fact.station && other.subject === fact.subject &&
              other.source !== fact.source && other.seenAt === fact.seenAt && impliesProximity(other))
            return other;
        }
        return null;
      }
      function consider(fact) {
        if (!relevant(fact)) return;
        const { source, subject, kind, seenAt } = fact;
        const age = elapsed - seenAt;
        // A second observer need not have found the damage themselves to
        // corroborate who was there. Require the same place and observation
        // instant. This supports proximity, never the act or the time of damage.
        const near = impliesProximity(fact) ? fact : kind === "passing" ? corroboratedNear(fact) : null;
        if (subject === actor.id && (kind === "spoil" || near)) underPressure = true;
        if (!scores.has(subject)) return;
        const own = source === actor.id;
        let weight;
        if (kind === "spoil") {
          witnessedSpoil.add(subject);
          weight = own ? 3.5 : 1.05 * confidence;
        } else if (near) {
          weight = own ? 0.82 : 0.49 * confidence;
          // An independently placed pupil was still seen here earlier.
          // The alibi weakens the inference, not the sighting.
          if (supportedAlibis.get(near.incident)?.has(subject)) weight /= 2;
        } else if (kind === "work") {
          weight = own ? -0.5 : -0.25 * confidence;
        } else return;
        weigh(source, subject, age > 42 && !(own && kind === "spoil") ? weight * 0.68 : weight);
      }
      // Only original witnesses can contribute evidence. Hearing one witness
      // again, or hearing their own or another pupil's retelling, adds no weight.
      for (const fact of publicEvidence.values()) consider(fact);
      for (const target of scores.keys()) {
        const known = eyewitness(actor, meeting.focus, target);
        if (known) consider(known);
      }
      for (const { seat, target, kind } of meeting.lines) {
        if (target === actor.id && kind === "suspect") underPressure = true;
        if (!scores.has(target)) continue;
        if (kind === "suspect") weigh(seat, target, 0.25 * confidence);
        if (kind === "defend") weigh(seat, target, -0.31 * confidence);
      }
      for (const { target, weight } of strongest.values()) {
        // Real help is useful context for weak suspicions, not an alibi for
        // a separate act that a pupil actually saw.
        if (weight > 0 || !witnessedSpoil.has(target))
          scores.set(target, scores.get(target) + weight);
      }
      let top = 0;
      const pressure = underPressure ? 0.8 : 1;
      let best = (0.48 + caution * 0.42 + actor.ballotRandom() * 0.32) * pressure;
      for (const [target, score] of scores) {
        if (score > best) {
          best = score;
          top = target;
        }
      }
      return top;
    }

    function resolve(target) {
      const points = Object.freeze({ ...meeting.points, [YOU]: target });
      const { detention, counts, highest, leaders } = verdict(points);
      const reason =
        detention !== null
          ? `${nameOf(detention)} led with ${highest} and ${detention === YOU ? "go" : "goes"} to detention.`
          : leaders.length === 1
            ? `Skip led with ${highest}. Nobody goes to detention.`
            : `Tie at ${highest}: ${leaders.map(humanPoint).join(" / ")}. Nobody goes to detention.`;
      publishMeeting(Object.freeze({
        detention,
        counts: Object.freeze(counts),
        highest,
        leaders: Object.freeze(leaders),
        reason,
        points,
      }));
      hearings = Object.freeze([...hearings, meetingView]);
      for (const id of IDS)
        log(`${nameOf(id)} pointed to ${humanPoint(points[id])}.`);
      log(reason);
      if (detention === null) clue(reason, null, disclosure("meeting", null));
      phase = "tally";
    }

    function continueMeeting() {
      const { detention, reason, points } = meetingView.outcome;
      if (phase === "tally") {
        if (detention === null) {
          bellAt = elapsed + BELL_REST;
          phase = "return";
        } else {
          const caught = detention === prankster;
          finish(
            caught ? "class" : "prank",
            detention === YOU
              ? `You were sent to detention${caught ? " and were the prankster." : ", but weren’t the prankster."}`
              : `${nameOf(detention)} was sent to detention${caught ? " and was the prankster." : ", but wasn’t the prankster."}`,
            detention,
            points,
            meeting.points,
          );
          meeting = null;
        }
        return;
      }
      phase = "roam";
      syncJob();
      message = reason;
      meeting = null;
      meetingView = null;
    }

    function finish(winner, reason, detention = null, points = null, locked = null) {
      phase = "end";
      player.route = [];
      meetingView = null;
      message = "";
      receipt = null;
      log(reason);
      log(
        prankster === YOU ? "You were the prankster." : `${nameOf(prankster)} was the prankster.`,
      );
      for (const actor of people)
        if (actor) {
          actor.walking = false;
          actor.mood =
            actor.id === detention
              ? "caught"
              : (actor.id === prankster) === (winner === "prank")
                ? "happy"
                : "idle";
        }
      const alternatives = locked
        ? [0, ...PUPIL_IDS].map((target) => {
            const alternative = verdict({ ...locked, [YOU]: target }).detention;
            return Object.freeze({
              target,
              detention: alternative,
              won:
                alternative !== null &&
                (alternative === prankster ? "class" : "prank") === userSide,
            });
          })
        : EMPTY;
      result = Object.freeze({
        won: winner === userSide,
        winner,
        prankster,
        reason,
        detention,
        points,
        events: Object.freeze(events),
        alternatives: Object.freeze(alternatives),
      });
    }

    function nearby() {
      return stations.find((station) => reach(player, station));
    }

    function actions(station) {
      if (!station) return EMPTY;
      const mark = marks.get(station.id);
      const available = desk.actions(player, mark);
      if (station === bell) {
        if (ringRefusal(player, mark)) return available;
        return available.length ? [...available, ...RING] : RING;
      }
      if (bellWait() || !desk.canReport(player, mark)) return available;
      const { id } = desk.effect(player, mark);
      return [...available, Object.freeze({
        type: "report",
        station: station.id,
        label: "Report this mess",
        incident: id,
      })];
    }

    function posture(actor) {
      if (!active() || actor === player || actor.walking) return actor.mood;
      if (desk.busy(actor)) return desk.job(actor).stage === "choose" ? "thinking" : actor.mood;
      if (!actor.goal && actor.watching === actor.room) return "watching";
      return !actor.goal && actor.thinkAt > elapsed ? "thinking" : actor.mood;
    }

    function view() {
      const station = phase === "roam" ? nearby() : null;
      const actors = [];
      for (const actor of people)
        if (actor && (actor === player || phase === "end" || visible(player, actor))) {
          const { id, x, y, dx, dy, walk, walking } = actor;
          actors.push({ id, x, y, dx, dy, walk, walking, mood: posture(actor) });
        }
      if (routeSource !== player.route || previousRouteLength !== player.route.length) {
        routeSource = player.route;
        previousRouteLength = player.route.length;
        routeView = Object.freeze(routeSource.map(({ x, y }) => Object.freeze({ x, y })));
      }
      if (clueView.length !== clues.length) clueView = Object.freeze(clues.slice());
      let effects = EMPTY;
      if (active()) {
        for (const task of tasks) {
          const effect = desk.effect(player, marks.get(task.id));
          if (!effect) continue;
          if (effects === EMPTY) effects = [];
          effects.push(effect);
        }
      }
      const nearbyActions = actions(station);
      const planes = phase === "roam" ? desk.planeActions(player, people) : EMPTY;
      return {
        phase,
        side: userSide,
        actors,
        stations: publishedStations,
        cart: visible(player, library.station) ? (obstructed ? "aisle" : "bay") : null,
        nearby: station?.id ?? null,
        route: routeView,
        elapsed,
        remaining: seconds ? Math.max(0, seconds - elapsed) : null,
        ready,
        clues: clueView,
        actions: !planes.length ? nearbyActions : !nearbyActions.length ? planes : [...nearbyActions, ...planes],
        effects,
        emergency: desk.emergency(),
        sabotages: phase === "roam" ? desk.sabotages(player) : EMPTY,
        distraction: desk.distraction(player),
        job: phase === "job" ? desk.job(player) : null,
        meeting: meetingView,
        hearings,
        result,
        message,
        receipt,
        cooldown: bellWait(),
        sabotageWait: desk.wait(player),
      };
    }

    function tick(dt, input) {
      if (!(dt > 0) || !active()) return;
      elapsed = seconds ? Math.min(seconds, elapsed + dt) : elapsed + dt;
      if (seconds && elapsed >= seconds) {
        finish("prank", "The Open House deadline arrived before all five stations were ready.");
        return;
      }
      const wasWorking = phase === "job";
      desk.advance();
      if (!active()) return;
      syncJob();
      if (!wasWorking && phase === "roam") {
        const { x, y } = input;
        if (x || y) {
          if (player.route.length) player.route = [];
          ground.move(player, x, y, HUMAN_SPEED * dt);
        } else if (player.route.length) ground.follow(player, player.route, HUMAN_SPEED * dt);
        else player.walking = false;
        roomChanged(player);
        // A local effect is displayed immediately, not just on the next
        // periodic lookout scan. Keep even a one-step glimpse in Notes.
        for (const mark of marks.values()) {
          if (!mark.mess || incidentNotes.get(mark).get(player)?.damage || !visible(player, mark.station))
            continue;
          learnStation(player, mark);
        }
      }
      if (obstructed)
        for (const actor of people) {
          if (!actor) continue;
          const local = seesCart(actor);
          if (local && !actor.sawCart) refreshRoute(actor);
          actor.sawCart = local;
        }
      for (const actor of people)
        if (actor && elapsed >= actor.lookAt) {
          actor.lookAt = elapsed + 0.5;
          look(actor);
        }
      const emergency = desk.emergency();
      assignResponder(emergency);
      for (const actor of pupils) {
        movePupil(actor, dt, emergency);
        if (!active()) return;
      }
      syncJob();
    }

    function act(action) {
      if (!action || typeof action !== "object") return "That action is unavailable.";
      const { type, target, station } = action;
      if (type === "press" || type === "cancel" || type === "commit") {
        if (phase !== "job") return "There is no open chore.";
        const refusal = desk.input(player, action);
        syncJob();
        return refusal;
      }
      if (type === "question") {
        if (phase !== "meeting" || action.hearing !== meeting.id)
          return "There is no open discussion for that meeting.";
        if (meeting.questioned) return "The class has already taken a question.";
        if (!meeting.claims.includes(action.claim)) return "Choose a claim from this meeting.";
        question(action.claim);
        return "";
      }
      if (type === "speak") {
        if (phase !== "meeting" || action.hearing !== meeting.id)
          return "There is no open discussion for that meeting.";
        const { kind } = action;
        if (
          !["accuse", "defend", "ask", "pass"].includes(kind) ||
          (kind === "pass" ? target !== 0 : target === YOU || !IDS.includes(target))
        )
          return "Choose a classmate or pass.";
        speak(kind, target);
        return "";
      }
      if (type === "point") {
        if (phase !== "vote" || action.hearing !== meeting.id)
          return "There is no open vote for that meeting.";
        if (target !== 0 && (target === YOU || !IDS.includes(target)))
          return "Choose a classmate or Skip.";
        resolve(target);
        return "";
      }
      if (type === "continue") {
        if ((phase !== "tally" && phase !== "return") ||
            action.hearing !== meeting.id || action.phase !== phase)
          return "There is no matching meeting step to continue from.";
        continueMeeting();
        return "";
      }
      if (phase !== "roam") return "Finish what is open before moving or using a station.";
      if (type === "go") {
        if (!Number.isFinite(action.x) || !Number.isFinite(action.y))
          return "Choose a spot on the floor.";
        if (action.floor && !(seesCart(player) ? ground : clearGround).clear(action.x, action.y)) {
          player.route = [];
          return "Blocked · choose clear floor or a station on the map.";
        }
        tapGoal = { x: action.x, y: action.y };
        player.route = pathTo(player, tapGoal);
        return "";
      }
      if (type === "plane") return throwPlane(player, action);
      if (type === "clear") return desk.clear(player, action.id);
      if (type === "sabotage") return desk.sabotage(player, action);
      const mark = marks.get(station);
      if (type === "work" || type === "counter" || type === "restore") {
        if (!mark || (mark.station === bell && type !== "restore")) return "There is no project there.";
        const refusal = desk.start(player, mark, action);
        syncJob();
        return refusal;
      }
      if (type === "report") return report(player, mark, action.incident);
      if (type === "ring") {
        const refusal = ringRefusal(player, mark);
        if (refusal) return refusal;
        beginMeeting(player, "You rang the meeting bell.", null);
        return "";
      }
      return "That action is unavailable.";
    }

    return Object.freeze({ view, tick, act, tryGuestPoint, guestSubmissionId, lockedPoints, openFinalVote });
  }

  function verdict(points) {
    const counts = Array(seats.length).fill(0);
    for (const voter of IDS) {
      const candidate = points[voter];
      if (candidate === voter || (candidate !== 0 && !IDS.includes(candidate)))
        throw new RangeError("A full ballot must have one legal choice per pupil.");
      counts[candidate]++;
    }
    const highest = Math.max(...counts);
    const leaders = counts.flatMap((count, id) => (count === highest ? [id] : []));
    return {
      detention: leaders.length === 1 && leaders[0] !== 0 ? leaders[0] : null,
      counts, highest, leaders,
    };
  }

  return Object.freeze({ open });
})();
