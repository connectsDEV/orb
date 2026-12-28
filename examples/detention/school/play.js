(() => {
  "use strict";
  if (DetentionGuest.isGuest) return;
  const $ = (id) => document.getElementById(id);
  const world = $("world"),
    modal = $("window"),
    content = $("content"),
    nav = $("actions"),
    pad = $("control-pad"),
    hallEffects = $("station-condition");
  const { stations, seats, rooms, roomAt, you, clock } = Campus;
  const others = seats.flatMap((seat, id) => (seat && id !== you ? [id] : []));
  const names = (id) => (id ? seats[id].name : "Skip");
  const locationName = (s) => rooms.find((r) => r.id === s.room).name;
  const list = (items, fn) => items.map(fn).join("");
  const portrait = (n, mood = "idle") =>
    `<canvas aria-hidden="true" data-pupil="${n}"${n === you ? " data-human" : ""} data-mood="${mood}" width="100" height="100"></canvas>`;
  const button = (action, text, cls = "") =>
    `<button type="button" data-command="${action}" class="${cls}">${text}</button>`;
  const plain = (id, value) => {
    if ($(id).textContent !== value) $(id).textContent = value;
  };
  const startButton = document.querySelector("[data-command=start]");
  const lobby = $("lobby");
  const soundButton = $("sound");
  const localSounds = { paint: "ink", science: "tags", plants: "divert", books: "cart" };
  const finishingSounds = { paint: "scribble", science: "drop", plants: "water", books: "paper", music: "practice" };
  const symbol = (s) => `<span class="room-symbol" aria-hidden="true">${SchoolView.symbol(s)}</span>`;
  const preference = matchMedia("(prefers-reduced-motion: reduce)");
  let motion = !preference.matches,
    sound = false,
    soundUnavailable = false;
  let guestRound = null,
    guestMode = null,
    roleSlipRematch = false,
    openingGuestRoom = false;
  const guestPanel = (kind = "room") => guestRound
    ? `<section id="guest-host-panel" class="guest-pass" data-panel="${kind}" aria-label="Rue’s guest meeting"></section>`
    : "";
  let table = null,
    view = null,
    destination = null,
    previous = 0,
    busy = "",
    workCard = null,
    opener = null,
    selected,
    statement;
  let clockStart = 0,
    viewed = 0,
    lastClue = 0,
    lastMessage = "",
    lastReceipt = null,
    lastSignal = null,
    localSound = null,
    lastAvailability = "",
    lastReady = null,
    lastLocation = "",
    lastGoal = "",
    showFirstProjectHint = false,
    ticket = 0;
  let pauseOnReturn = false,
    wallTime = 0,
    blocked = false;
  // A second tap on a disappearing button must not become a floor route.
  let entranceTap;
  let controlPress = null,
    spacePress = null;
  const moves = Moves.bind(pad, () => {
    if (busy || view?.phase !== "roam") return;
    if (view.route.length) {
      stopRoute();
      toast("Route cancelled · walking by hand", 1250);
    }
  });
  function stopRoute() {
    if (!view?.route.length || view.phase !== "roam") return;
    const { x, y } = me();
    table.act({ type: "go", x, y });
    view = table.view();
  }
  function newSeed() {
    const v = new Uint32Array(1);
    do crypto.getRandomValues(v);
    while (!v[0]);
    return v[0];
  }
  function playSound(kind) {
    if (sound) Foley.cue(kind);
  }
  const soundLabel = () => soundUnavailable ? "Sound unavailable" : sound ? "Sound on" : "Sound off";
  function setSound(enabled) {
    sound = Foley.on(enabled);
    soundUnavailable = enabled && !sound;
    soundButton.setAttribute("aria-pressed", String(sound));
    soundButton.querySelector("use").setAttribute("href", sound ? "#sound-on" : "#sound-off");
    soundButton.title = soundLabel();
    if (soundUnavailable && !busy) announce("Sound unavailable. You can keep playing without it.");
  }
  function resumeSound(event) {
    if (sound && event.isTrusted && !event.target.closest("#sound, [data-command=sound-toggle]")) Foley.resume();
  }
  // Floor routing starts on pointerdown, before a mouse click can unlock audio.
  world.addEventListener("pointerdown", resumeSound, true);
  document.addEventListener("click", resumeSound, true);
  document.addEventListener("keydown", resumeSound, true);
  function setMotion(enabled) {
    motion = enabled;
    document.body.dataset.motion = motion ? "on" : "off";
    SchoolView.reset();
  }
  setMotion(motion);
  preference.addEventListener("change", () => setMotion(!preference.matches));
  function resetInput() {
    moves.reset();
    blocked = false;
  }
  function announce(text) {
    plain("speak", text);
  }
  function toast(text, duration = 3700) {
    const receipt = $("live-message");
    if (text && receipt.hidden) announce(text);
    plain("live-message", text);
    receipt.hidden = !text;
    clockStart = view?.elapsed ?? 0;
    ticket = duration / 1000;
  }
  function paintPortraits(host) {
    for (const face of host.querySelectorAll("[data-pupil]"))
      face
        .getContext("2d")
        .drawImage(SchoolView.portrait(+face.dataset.pupil, face.dataset.mood), 0, 0);
  }
  function show(tab, tag, title, body, locked = false) {
    Foley.clear();
    if (!modal.open) opener = document.activeElement;
    disposeTask();
    resetInput();
    busy = tab;
    modal.dataset.page = tab;
    $("dismiss").hidden = locked;
    $("dismiss").setAttribute("aria-label", tab === "job" ? "Leave work" : "Close");
    plain("window-title", title);
    plain("window-tag", tag);
    // Only local, typed engine values and preset choices enter the interface.
    content.innerHTML = body;
    guestRound?.render();
    paintPortraits(content);
    if (!modal.open) modal.showModal();
    modal.scrollTop = 0;
    $("window-title").focus({ preventScroll: true });
  }
  function hide(restoreFocus = false) {
    Foley.clear();
    disposeTask();
    resetInput();
    busy = "";
    previous = 0;
    if (modal.open) modal.close();
    content.replaceChildren();
    if (view) world.focus({ preventScroll: true });
    else if (restoreFocus && opener?.getClientRects().length && !opener.disabled) opener.focus();
    opener = null;
  }
  function clearHall() {
    nav.replaceChildren();
    hallEffects.replaceChildren();
    toast("");
    announce("");
    lastAvailability = "";
  }
  function welcome(setup = false) {
    void closeGuestRoom();
    guestMode = null;
    table = null;
    view = null;
    destination = null;
    entranceTap = null;
    clearHall();
    hide();
    document.body.dataset.screen = "lobby";
    for (const id of ["heads-up", "score", "location", "pause-game"]) $(id).hidden = true;
    lobby.scrollTop = 0;
    SchoolView.reset();
    if (setup) {
      lobby.querySelector("[data-command=credits]").focus({ preventScroll: true });
    } else startButton.focus();
  }
  const copy = {
    class: "Finish five projects or catch the prankster.",
    prank: "Do real work for cover or quietly undo it. Delay Open House or get a classmate sent to detention.",
    surprise: "Find out which side you’re on in your private role slip.",
  };
  const side = () => document.querySelector("input[name=side]:checked").value;
  const jobs = () => view.stations.filter((s) => s.kind !== "bell");
  const me = (round = view) => round.actors.find((a) => a.id === you);
  const roleName = (round) => (round.side === "prank" ? "Prankster" : "Classmate");
  function pickNext(round = view) {
    const player = me(round);
    let closest = null,
      best = Infinity;
    for (const s of round.stations) {
      if (s.kind === "bell" || s.ready) continue;
      const d = Math.hypot(player.x - s.x, player.y - s.y);
      if (d < best) {
        best = d;
        closest = s;
      }
    }
    return closest ?? round.stations.find((s) => s.kind === "bell");
  }
  function roundObjective(round) {
    const untimed = round.remaining === null;
    if (round.side === "class")
      return `Finish all five projects or vote the prankster into detention. ${
        untimed ? "No deadline. Detaining a classmate loses the round." : "Lose on a wrong detention or if time runs out."
      }`;
    return `${untimed ? "No deadline. Get a classmate detained." : "Run out the clock or get a classmate detained."} You lose if all five projects are ready or you go to detention.`;
  }
  function firstMove(round) {
    const near = round.actions.find((action) => action.type === "work");
    const station = near ? round.stations.find((s) => s.id === near.station) : pickNext(round);
    const lead = station.kind === "bell"
      ? "You can walk to the hall bell or keep watching."
      : `Try ${station.label} in the ${locationName(station)}. Up close, choose <strong>${station.ready ? `Check ${station.label}` : near?.label ?? station.name}</strong> or press E.`;
    const alternative = round.side === "class"
      ? "Use Map (M) to get there. Repair emergencies to resume sign-offs."
      : "Map (M) lets you cut the lights or trigger a false alarm. Try a paper plane near a worker.";
    return `<p>${lead}</p><p>${alternative}</p>`;
  }
  function closeGuestRoom() {
    const old = guestRound;
    guestRound = null;
    if (!old) return Promise.resolve();
    return old.close().catch(() => {
      plain("guest-setup-status", "The previous room did not confirm closure. A new guest room will check again before opening.");
    });
  }
  async function hostGuestMeeting(mode, rematch, trigger) {
    if (openingGuestRoom) return;
    openingGuestRoom = true;
    trigger.disabled = true;
    startButton.disabled = true;
    plain("guest-setup-status", "");
    const priorPage = busy;
    let opened;
    try {
      await closeGuestRoom();
      opened = await DetentionGuest.open(mode);
      if (busy !== priorPage || (rematch && view?.phase !== "end")) {
        await opened.close();
        return;
      }
      guestRound = opened;
      guestMode = mode;
      deal(rematch);
      roleSlip();
      playSound("paper");
    } catch {
      const error = rematch && content.querySelector("[data-guest-rematch-error]");
      if (error) {
        error.textContent =
          "Couldn’t open a fresh guest room. Try again or change setup to play offline.";
      } else plain("guest-setup-status", "Couldn’t open a guest room in this mode. Try another mode or enter school offline.");
    } finally {
      openingGuestRoom = false;
      trigger.disabled = false;
      startButton.disabled = false;
    }
  }
  function deal(rematch = false) {
    roleSlipRematch = rematch;
    Foley.clear();
    view = null;
    destination = null;
    clearHall();
    for (const id of ["heads-up", "score", "location", "pause-game"]) $(id).hidden = true;
    table = Bell.open({ side: side(), seconds: Number($("duration").value), seed: newSeed(), guestSeat: guestRound ? 1 : null });
  }
  function roleSlip() {
    const round = table.view();
    show(
      "role",
      `Private role slip · ${round.remaining === null ? "Untimed" : clock(round.remaining)}`,
      roleName(round),
      `<div class="role-slip" data-side="${round.side}">
        <figure class="role-pupil">${portrait(you)}<figcaption><strong>You’re the raccoon</strong><span>For your eyes only</span></figcaption></figure>
        <section class="role-card"><h3>Your objective</h3><p>${roundObjective(round)}</p></section>
      </div>
      <section class="role-card"><h3>One possible first move</h3>${firstMove(round)}</section>
      <div class="buttons">${button("ready", "Ready · start round", "action")}${button("credits", "Settings")}${button("lobby", "Back to lobby")}</div>
      <p class="hint role-wait">The round waits until you’re ready.</p>${guestPanel()}`,
    );
  }
  function beginRound(rematch) {
    view = table.view();
    viewed = lastClue = wallTime = 0;
    lastMessage = lastAvailability = lastLocation = lastGoal = "";
    lastReady = lastReceipt = lastSignal = localSound = routeStation = null;
    controlPress = spacePress = null;
    showFirstProjectHint = !rematch;
    lastEmergency = null;
    pauseOnReturn = false;
    selected = null;
    statement = "ask";
    destination = pickNext().id;
    document.body.dataset.screen = "school";
    for (const id of ["heads-up", "score", "location", "pause-game"]) $(id).hidden = false;
    plain("team", roleName(view));
    clearHall();
    hide();
    SchoolView.reset();
    syncHud();
    syncHall();
    const role = `You’re the ${roleName(view)}.`;
    toast(rematch ? role : `${role} Use ? to read your role and first moves again.`, rematch ? 2200 : 5500);
    SchoolView.render(view, destination, 0, 0, motion, false);
  }
  function stationStatus(s) {
    if (view.emergency?.station === s.id) return `Emergency · ${view.emergency.label}`;
    if (s.kind === "bell")
      return view.cooldown > 0 ? `Ready in ${Math.ceil(view.cooldown)} s` : "Call meeting";
    return s.ready ? "Ready · can be checked" : "Not ready";
  }
  function sabotagePanel() {
    if (view.side !== "prank") return "";
    const allowed = view.sabotages.length > 0;
    const instruction = allowed ? "Trigger remotely · one at a time"
      : view.emergency ? "Resolve the emergency first"
      : view.sabotageWait > 0 ? `Shared cooldown · ${Math.ceil(view.sabotageWait)}s of play left`
      : "Another prank is underway";
    return `<section class="map-pranks" aria-labelledby="prank-title">
      <h3 id="prank-title">Sabotage</h3><p>${instruction}</p>
      <div class="prank-tools">
        <button data-sabotage="lights" ${allowed ? "" : "disabled"}>
          <svg viewBox="0 0 40 40" aria-hidden="true"><path d="M13 22Q4 8 20 5C34 5 33 17 27 22L24 28H16ZM15 32H25M18 36H22M4 5L35 35"/></svg>
          <span>Lights out<small>Limit everyone’s sight · reset in Science</small></span>
        </button>
        <button data-sabotage="alarm" ${allowed ? "" : "disabled"}>
          <svg viewBox="0 0 40 40" aria-hidden="true"><path d="M8 30L10 15Q20 2 30 15L32 30ZM4 35H36M20 2V6M3 12L6 14M37 12L34 14M15 25L16 17"/></svg>
          <span>False fire alarm<small>Draw pupils back · reset in the hall</small></span>
        </button>
      </div>
    </section>`;
  }
  function drawMap() {
    show(
      "map",
      "Paused · choose a station",
      "School map",
      `${sabotagePanel()}<p>Pick a destination to walk there. Use keys or the stick to take over.</p><canvas id="minimap" width="888" height="648" aria-hidden="true"></canvas><div class="map-list">${list(view.stations, (s) => `<button data-destination="${s.id}" aria-pressed="${destination === s.id}"><strong>${symbol(s)} ${locationName(s)}</strong><small>${s.label} · ${stationStatus(s)}</small></button>`)}</div>`,
    );
    const map = $("minimap");
    SchoolView.minimap(map, view, destination);
    map.addEventListener("click", (event) => {
      const r = map.getBoundingClientRect(),
        x = ((event.clientX - r.left) / r.width) * Campus.w,
        y = ((event.clientY - r.top) / r.height) * Campus.h;
      const s =
        stations.find((station) => Math.hypot(x - station.x, y - station.y + 35) < 88) ??
        stations.find((station) => station.room === roomAt(x, y).id);
      gotoStation(s.id);
      rememberEntrance(event, true);
    });
  }
  function gotoStation(id) {
    const s = stations.find((v) => v.id === id);
    if (modal.open) hide();
    destination = id;
    walkTo(s);
  }
  let routeStation = null;
  function walkTo({ x, y, label, id }) {
    resetInput();
    routeStation = id ?? null;
    if (!send({ type: "go", x, y, floor: !id })) return;
    if (!view.route.length) {
      toast(label ? `You’re beside ${label}.` : "You’re already here.", 1600);
      return;
    }
    playSound("select");
    toast(label ? `Walking to ${label} · move to cancel` : "Walking to the mark", 1450);
  }
  function notes() {
    viewed = view.clues.length;
    show(
      "notes",
      "Private · clock paused",
      "My notebook",
      `<p class="hint">You can only witness actions nearby, in the same room. Near a mess doesn’t mean guilty.</p>${Notebook.pages(view)}${hearingHistory()}<h3>In sight now</h3><p>${
        view.actors
          .filter((a) => a.id !== you)
          .map((a) => names(a.id))
          .join(", ") || "Nobody else in sight."
      }</p><div class="buttons">${button("resume", "Back to school", "action")}${button("map", "Map")}</div>`,
    );
    playSound("notebook");
  }
  function pause() {
    show(
      "pause",
      "Round paused",
      "Take a breather",
      `<p><strong>${roleName(view)}.</strong> ${roundObjective(view)}</p><p class="note">${view.remaining === null ? "Untimed round" : clock(Math.ceil(view.remaining)) + " until Open House"} · ${view.ready} of 5 ready</p>${button("resume", "Resume", "action")}<div class="buttons">${button("help", "Rules")}${button("notes", "Notes")}${button("motion", motion ? "Motion on" : "Motion off")}${button("sound-toggle", soundLabel())}</div>${button("leave", "Leave round")}${guestPanel()}`,
    );
  }
  function help() {
    show(
      "help",
      view ? "Paused · rules" : "One player · six local bots",
      view ? `${roleName(view)} field guide` : "Open House field guide",
      `<p>You’re the raccoon. ${view ? roundObjective(view) : "One pupil is the prankster."}</p>
      <ol class="tips"><li><strong>Walk or watch.</strong> Use WASD, arrows, the stick, a floor tap or Map (M). Choose when to work.</li>
      <li><strong>Prepare and finish.</strong> Use the nearby button or E. Completed steps stay if you leave. The final check looks the same for both sides.</li>
      <li><strong>Stop a prank.</strong> Intervene at the first warning. A confirmed emergency blocks all sign-offs until repaired. Use the alert to get there. The clock keeps running.</li>
      <li><strong>Map sabotage.</strong> The Prankster can cut everyone’s sight or sound a false fire alarm from anywhere. Restore lights in Science or reset the alarm in the hall. Neither calls a meeting. The person at the reset might be helping.</li>
      <li><strong>Paper plane.</strong> Distract someone preparing nearby instead of playing a room prank. Both share a cooldown. Clear a plane early or wait five seconds. You can still walk, report and vote.</li>
      <li><strong>Call a meeting.</strong> Report damage up close or ring the hall bell. Discuss, then choose a pupil or Skip and lock your vote. A tie or leading Skip resumes the round. Check Notes (N); being nearby isn’t proof.</li></ol>
      <p class="hint">Esc pauses while you walk or lets you leave uncommitted work. ${guestRound ? "The other pupils are local bots during play. The guest can cast only Rue’s first ballot." : "The six other pupils are local bots."}</p><div class="buttons">${button("resume", view ? "Resume" : "Got it", "action")}${button("credits", "Credits & controls")}</div>`,
    );
  }
  function credits() {
    show(
      "credits",
      "Private · After the Bell",
      "Settings & credits",
      `<div class="buttons">${button("motion", motion ? "Motion on" : "Motion off")}${button("sound-toggle", soundLabel())}</div><p>These choices last until you reload. Motion off removes idle animation and camera smoothing. You can play without sound.</p><p>Original animal school, drawing, movement and sounds for MozQuest. No account, server or microphone.</p><details><summary>Typeface credits</summary><p>Bricolage and Atkinson are provided under the SIL Open Font License.</p><pre id="notices"></pre></details>${button("resume", "Close", "action")}`,
    );
    $("notices").textContent =
      $("font-licenses")?.content.textContent ??
      "See school/licenses/bricolage-OFL.txt and school/licenses/atkinson-OFL.txt in this checkout.";
  }
  function disposeTask() {
    workCard?.cleanup?.();
    workCard = null;
  }
  const canLeave = (job) =>
    job.stage === "prepare" || job.stage === "setting" || job.stage === "choose";
  function openWorkCard(job) {
    const station = stations.find((s) => s.id === job.station);
    show(
      "job",
      locationName(station),
      station.label,
      `<section class="work-card">
        <div class="job-status note">
          <h3 id="job-label" tabindex="-1"></h3><p id="job-detail"></p>
          <button id="job-alert" type="button" data-command="respond" hidden></button>
          <p class="job-clocks"><span id="job-time" role="timer"></span><span id="job-deadline" role="timer"></span></p>
          <p class="job-receipt" id="job-receipt" role="status"></p>
        </div>
        <div class="room-picture" hidden></div>
        <div class="chores" hidden></div>
        <div class="job-choices" hidden><div class="buttons" id="job-choices"></div><p class="hint" id="job-cooldown"></p></div>
        <div class="local-effects"></div>
        <div class="buttons">${button("cancel", "Leave work")}</div>
      </section>`,
    );
    workCard = {
      shell: content.firstElementChild,
      host: content.querySelector(".chores"),
      picture: content.querySelector(".room-picture"),
      effects: content.querySelector(".local-effects"),
      leave: content.querySelector("[data-command=cancel]"),
      board: null,
      cleanup: null,
    };
    workCard.host.dataset.jobKind = job.kind;
  }
  function secondsLeft(until) {
    return Math.max(0, Math.ceil(until - view.elapsed));
  }
  function syncWorkCard() {
    const job = view.job;
    if (!workCard) openWorkCard(job);
    const card = workCard;
    if (card.job !== job) {
      const active = document.activeElement;
      const choices = $("job-choices");
      const inControls = card.host.contains(active) || choices.contains(active);
      const leaving = active === card.leave || active === $("dismiss");
      card.shell.dataset.jobStage = job.stage;
      card.leave.parentElement.hidden = $("dismiss").hidden = !canLeave(job);
      card.host.hidden = !job.board;
      choices.parentElement.hidden = job.stage !== "choose";
      plain("job-label", job.label);
      plain("job-detail", job.board?.finishing ? "" : job.detail);
      if (card.board !== job.board) {
        if (job.board) {
          card.cleanup = Chores.mount(card.host, job.board, (control) => {
            const current = view?.job;
            if (workCard !== card || !current?.board ||
                !send({ type: "press", job: current.id, control })) return;
            const board = view.job?.board;
            if (view.phase === "job" && board !== current.board)
              playSound(board?.cue ?? finishingSounds[current.kind]);
          });
        } else {
          card.cleanup();
          card.cleanup = null;
        }
        card.board = job.board;
      }
      for (const [index, choice] of job.choices.entries()) {
        let control = choices.querySelector(`[data-commit="${choice.choice}"]`);
        if (!control) {
          control = document.createElement("button");
          control.type = "button";
          control.dataset.commit = choice.choice;
          control.className = "action";
          choices.insertBefore(control, choices.children[index] ?? null);
        }
        if (control.textContent !== choice.label) control.textContent = choice.label;
      }
      for (const control of Array.from(choices.children))
        if (!job.choices.some((choice) => choice.choice === control.dataset.commit)) control.remove();
      if (choices.firstElementChild && card.job?.stage === "setting" && active === $("job-label"))
        focusVisible(choices.firstElementChild);
      else if ((inControls && (card.job?.stage !== job.stage ||
          (!active.isConnected && !card.host.contains(document.activeElement)))) ||
          (!canLeave(job) && leaving))
        focusVisible($("job-label"));
      card.job = job;
    }
    const alert = $("job-alert");
    alert.hidden = !view.emergency || !canLeave(job);
    if (!alert.hidden) plain("job-alert", `Emergency · ${roomAtStation(view.emergency.station)} · Save & go`);
    card.picture.hidden = !!job.board || job.stage === "setting" || job.stage === "restore";
    if (!card.picture.hidden)
      picture(card.picture, job.station, job.picture, job.choice, job.until);
    plain("job-time", job.until === null ? "" : `Step: ${secondsLeft(job.until)} s left`);
    plain("job-deadline", view.remaining === null ? "Round: untimed" : `Open House: ${clock(Math.ceil(view.remaining))} left`);
    plain("job-cooldown", job.stage === "choose" && view.sabotageWait > 0
      ? `Mischief cooldown: ${Math.ceil(view.sabotageWait)} s`
      : "");
    syncEffects(card.effects);
  }
  function stopWork() {
    const job = view?.job;
    return busy === "job" && job && canLeave(job) && send({ type: "cancel", job: job.id });
  }
  function picture(host, id, stage, choice, until) {
    const duration = { handling: 3, prevent: 1.5, repair: 1.5, tell: 4 }[stage];
    const progress = duration ? Math.max(0, Math.min(1, 1 - (until - view.elapsed) / duration)) : 0;
    const gauge = id === "sprouts" && stage === "repair";
    const steps = motion ? 12 : gauge ? 4 : 1;
    const step = motion || gauge ? Math.floor(progress * steps) : 1;
    const key = `${id}/${stage}/${choice}/${step}/${steps}`;
    if (host.dataset.frame === key) return;
    host.dataset.frame = key;
    const station = stations.find((s) => s.id === id);
    host.innerHTML = Workshop.card({ station }).picture({ stage, choice, progress: step / steps });
  }
  function syncEffects(host) {
    const effects = view.effects;
    for (const [index, effect] of effects.entries()) {
      let notice = host.children[index];
      if (!notice) {
        notice = document.createElement("div");
        notice.className = "local-effect";
        notice.innerHTML = `<strong></strong><p></p><span role="timer"></span><div class="room-picture"></div>`;
        host.append(notice);
      }
      if (notice.dataset.effect !== effect.stage) notice.dataset.effect = effect.stage;
      const [label, detail, timer, art] = notice.children;
      picture(art, effect.station, effect.stage, null, effect.until);
      if (label.textContent !== effect.label) label.textContent = effect.label;
      if (detail.textContent !== effect.detail) detail.textContent = effect.detail;
      const time = effect.stage === "tell"
        ? `${secondsLeft(effect.until)} s to intervene`
        : "Repair to resume sign-offs";
      if (timer.textContent !== time) timer.textContent = time;
    }
    while (host.children.length > effects.length) host.lastElementChild.remove();
  }
  const verbs = {
    ask: ["Ask", "Ask a pupil what they saw."],
    accuse: ["Accuse", "Say why you suspect a pupil."],
    defend: ["Defend", "Say why you wouldn’t blame a pupil yet."],
  };
  const roomName = (id) => rooms.find((room) => room.id === id)?.name;
  function hearingSource(m) {
    return `<div class="entry hearing-call">${portrait(m.caller)}<div><b>${names(m.caller)} called the class</b><p>${m.reason}</p><small>${roomName(m.room)} · ${clock(m.time)} played</small></div></div>`;
  }
  function hearingLine(m, i, active = false) {
    const line = m.lines[i];
    const { seat, section, kind, source, replyingTo } = line;
    const place = stations.find(({ id }) => id === line.station)?.label ?? roomName(line.room);
    const prior = replyingTo && replyingTo.hearing !== m.id
      ? view.hearings.find(({ id }) => id === replyingTo.hearing)
      : null;
    const disputed = replyingTo && (prior ?? m).lines[replyingTo.claim];
    const label = kind === "conflict" ? "Earlier claim" : kind === "question" ? "Question" :
      kind === "echo" ? "Retelling" : section === "inferred" ? "Interpretation" :
      (section === "firsthand" || section === "reported") ? "Sighting claim" :
      disputed ? "Reply" : "Statement";
    const facts = [
      label,
      place,
      line.seenAt == null ? null : clock(line.seenAt),
      source != null && source !== seat ? `Source: ${names(source)}` : null,
      line.origin,
      disputed && kind !== "question" ? (prior ? `Meeting ${view.hearings.indexOf(prior) + 1}` : `In reply to ${names(disputed.seat)}`) : null,
    ].filter(Boolean);
    const ref = `claim-${i}`;
    const openClaim = active && view.phase === "meeting" && !m.questioned && m.claims.includes(i);
    return `<article class="entry hearing-line" data-kind="${label}"${active ? ` data-discussion-line="${i}" tabindex="-1" aria-labelledby="${ref}-speaker ${ref}-context" aria-describedby="${ref}-text"` : ""}>${portrait(seat, "talk")}<div><b class="tag-name"${active ? ` id="${ref}-speaker"` : ""}>${names(seat)}</b><small${active ? ` id="${ref}-context"` : ""}>${facts.join(" · ")}</small><p${active ? ` id="${ref}-text"` : ""}>${line.text}</p>${openClaim ? `<button type="button" data-question="${i}" aria-label="Question ${names(seat)}’s claim" aria-describedby="${ref}-context ${ref}-text">Question claim</button>` : ""}</div></article>`;
  }
  function hearingCounts({ counts, leaders }) {
    return `<ul class="hearing-counts" aria-label="Ballots counted">${list(
      [0, you, ...others].filter((id) => counts[id]),
      (id) => `<li>${names(id)} <b>${counts[id]}</b>${leaders.includes(id) ? "<small>Lead</small>" : ""}</li>`,
    )}</ul>`;
  }
  function sealedBallots({ points }) {
    return `<details><summary>Who voted for whom</summary><ul class="hearing-counts" aria-label="Sealed choices">${list(
      [you, ...others],
      (id) => `<li>${names(id)} → <b>${names(points[id])}</b></li>`,
    )}</ul></details>`;
  }
  function hearingHistory(ended = false) {
    if (!view.hearings.length) return "";
    const title = ended ? "Meeting record" : "Earlier meetings";
    return `<details class="hearing-history"><summary>${title} (${view.hearings.length})</summary><ol>${list(view.hearings, (m, i) => {
      const { outcome } = m;
      const consequence = outcome.detention === null ? "Back to work" : `Detention: ${names(outcome.detention)}`;
      const label = `Meeting ${i + 1} · ${clock(m.time)}${ended ? ` · ${consequence}` : ""}`;
      return `<li><details><summary>${label}</summary>${hearingSource(m)}<p><strong>${outcome.reason}</strong>${ended ? ` Your ballot: ${names(outcome.points[you])}.` : ""}</p>${hearingCounts(outcome)}${sealedBallots(outcome)}<details><summary>${ended ? "Public claims and replies" : "Read discussion"}</summary>${list(m.lines, (_, index) => hearingLine(m, index))}</details></details></li>`;
    })}</ol></details>`;
  }
  function hearingIncident(vote = false) {
    const { caller, reason, room, time } = view.meeting;
    const art = vote
      ? `<path fill="#c5b9ed" d="M8 26h37v19H8zM8 26l7-8h25l5 8z"/><path d="M19 23h16"/><path fill="#fff8de" d="m20 6 16 4-5 14H16z"/><path d="m21 15 3 4 6-6"/>`
      : `<path fill="#aee1cf" d="M5 9h30v23H20l-9 7v-7H5z"/><path fill="#ffdf9b" d="M23 22h23v17h-4v6l-8-6H23z"/><path d="M12 17h16m-16 7h6m12 5h9m-9 5h5"/>`;
    return `<section class="hearing-incident" aria-labelledby="incident-title">
      <svg aria-hidden="true" viewBox="0 0 52 50">${art}</svg>
      <div><h3 id="incident-title" class="label">Why we met</h3><p><strong>${reason}</strong></p>
      <small>${roomName(room)} · ${clock(time)} played · Called by ${caller === you ? "you" : names(caller)}</small></div>
    </section>`;
  }
  function hearingTools(vote = false) {
    const transcript = vote ? `<details id="vote-discussion"><summary>Read discussion</summary><div class="chat" role="region" tabindex="0" aria-label="Meeting discussion"></div></details>` : "";
    return `<div class="hearing-toolbar">
      <div>${transcript}<details id="hearing-notes"><summary>Private notes (${view.clues.length})</summary>
        <div class="hearing-notes-pages" role="region" aria-label="Private notes and earlier meetings" tabindex="0">
          <p class="hint">Only you see these notes. A retelling isn’t another sighting.</p>
          <div data-notes-book></div>
        </div>
      </details></div>${button("sound-toggle", soundLabel())}
    </div>`;
  }
  function bindHearingTools() {
    const notes = $("hearing-notes");
    notes.addEventListener("toggle", () => {
      if (!notes.isConnected || !notes.open) return;
      updateHearingNotes();
      playSound("notebook");
    });
    const transcript = $("vote-discussion");
    transcript?.addEventListener("toggle", () => {
      if (!transcript.isConnected || !transcript.open) return;
      const chat = transcript.querySelector(".chat");
      if (chat.firstElementChild) return;
      chat.innerHTML = list(view.meeting.lines, (_, i) => hearingLine(view.meeting, i, true));
      paintPortraits(chat);
    });
  }
  function updateHearingNotes() {
    const notes = $("hearing-notes");
    const count = view.clues.length;
    const title = `Private notes (${count})`;
    if (notes.firstElementChild.textContent !== title) notes.firstElementChild.textContent = title;
    if (!notes.open) return;
    const pages = notes.querySelector("[data-notes-book]");
    if (pages.dataset.count !== String(count)) {
      if (pages.dataset.count === undefined && view.hearings.length) {
        pages.insertAdjacentHTML("afterend", hearingHistory());
        paintPortraits(pages.nextElementSibling);
      }
      pages.dataset.count = count;
      pages.innerHTML = Notebook.pages(view);
    }
    if (viewed !== count) {
      viewed = count;
      syncHud();
    }
  }
  function hearingRoster(label) {
    return `<div class="roster" role="group" aria-label="${label}">${list(others, (id) =>
      `<button type="button" data-choice="${id}" aria-pressed="false">${portrait(id)}${names(id)}</button>`,
    )}</div>`;
  }
  function hearing() {
    selected = null;
    statement = "ask";
    const guest = guestRound?.applies(view.meeting.id);
    show(
      "hearing",
      `Meeting ${view.hearings.length + 1} · clock paused`,
      "Discussion",
      `${hearingIncident()}
      <section class="discussion-thread" aria-labelledby="discussion-title">
        <h3 id="discussion-title" class="section-title">What pupils said</h3>
        <p class="hint" id="hearing-guide">You may question one claim, speak, or listen.</p>
        <div class="chat" role="region" tabindex="0" aria-labelledby="discussion-title"></div>
      </section>
      <div class="discussion-controls">
        <details id="hearing-speech"><summary id="hearing-step">Take the floor</summary>
          <div class="hearing-actions">
            <div class="options" role="group" aria-label="Ways to speak">${list(Object.entries(verbs), ([verb, [label]]) =>
              `<button type="button" data-verb="${verb}" class="voice" aria-pressed="${verb === statement}">${label}</button>`,
            )}</div>
            <p class="hint" id="speak-intent"></p>${hearingRoster("Pupils to address")}
            ${button("submit", "Ask…", "action")}
          </div>
        </details>
        ${button("pass", guest ? "Listen · open Rue’s ballot" : "Listen · go to Vote", "action")}
      </div>
      ${guest ? guestPanel() : ""}${hearingTools()}<p class="caution" data-hearing-error role="status"></p>`,
      true,
    );
    bindHearingTools();
    updateDiscussion();
    direction();
  }
  function updateDiscussion() {
    const m = view.meeting;
    const chat = content.querySelector(".discussion-thread .chat");
    const firstNew = chat.childElementCount;
    updateHearingNotes();
    if (m.questioned)
      for (const b of chat.querySelectorAll("[data-question]")) b.remove();
    let html = "";
    for (let i = firstNew; i < m.lines.length; i++) html += hearingLine(m, i, true);
    chat.insertAdjacentHTML("beforeend", html);
    for (let i = firstNew; i < chat.childElementCount; i++) paintPortraits(chat.children[i]);
    return firstNew;
  }
  function guestGate(waiting) {
    show(waiting ? "guest" : "sealing", `Meeting ${view.hearings.length + 1} · clock paused`,
      waiting ? "Awaiting Rue’s ballot" : "Locking the first six ballots",
      `${hearingIncident(true)}${guestPanel("sealing")}${hearingTools(true)}`, true);
    bindHearingTools();
  }
  function ballot() {
    selected = null;
    const guest = guestRound?.applies(view.meeting.id);
    const locked = others.filter((id) => view.meeting.participation[id]).length;
    show(
      "vote",
      `Meeting ${view.hearings.length + 1} · clock paused`,
      "Vote",
      `${hearingIncident(true)}
      <section class="hearing-actions ballot-paper" aria-labelledby="hearing-step">
        <div class="hearing-action-heading"><h3 id="hearing-step">Secret ballot</h3><span>Pick one, then lock.</span></div>
        ${hearingRoster("Pupils on the ballot")}
        <button type="button" data-choice="0" aria-pressed="false"><strong>Skip</strong> <span>Vote for no detention</span></button>
        <div class="hearing-seal"><p id="ballot-selection" role="status"></p>
          <button type="button" data-command="lock" class="action">Lock ballot</button>
        </div>
      </section>
      <p class="hearing-participation"><strong>${locked} of ${others.length} ${guest ? "other ballots" : "local bots"} locked</strong> · Choices stay hidden until all seven lock.</p>
      ${guest ? guestPanel() : ""}${hearingTools(true)}<p class="caution" data-hearing-error role="status"></p>`,
      true,
    );
    bindHearingTools();
    direction();
  }
  function direction() {
    const vote = view.phase === "vote";
    const [verb, hint] = verbs[statement];
    const submit = content.querySelector(vote ? "[data-command=lock]" : "[data-command=submit]");
    submit.textContent = vote
      ? selected === null ? "Lock ballot" : `Lock ballot: ${names(selected)}`
      : selected === null ? `${verb}…` : `${verb} ${names(selected)}`;
    submit.disabled = selected === null;
    if (vote) plain("ballot-selection", selected === null ? "No choice yet." : `Selected: ${names(selected)} · not locked`);
    else plain("speak-intent", hint);
    for (const b of content.querySelectorAll("[data-choice]"))
      b.setAttribute("aria-pressed", String(+b.dataset.choice === selected));
    for (const b of content.querySelectorAll("[data-verb]"))
      b.setAttribute("aria-pressed", String(b.dataset.verb === statement));
  }
  function focusVisible(node) {
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: "nearest" });
  }
  function question(claim, event) {
    if (busy !== "hearing" || view.phase !== "meeting" || !view.meeting.claims.includes(claim)) return;
    if (send({ type: "question", hearing: view.meeting.id, claim })) {
      rememberEntrance(event, true);
      playSound("scribble");
    }
  }
  function reply(pass, event) {
    if (busy !== "hearing" || view.phase !== "meeting" || (!pass && selected === null)) return;
    if (send({ type: "speak", hearing: view.meeting.id, kind: pass ? "pass" : statement, target: pass ? 0 : selected }))
      rememberEntrance(event, true);
  }
  function lockBallot(event) {
    if (busy !== "vote" || view.phase !== "vote" || selected === null || view.meeting.participation[you]) return;
    if (send({ type: "point", hearing: view.meeting.id, target: selected })) {
      rememberEntrance(event, true);
      if (view.meeting?.outcome) void guestRound?.prove(view.meeting);
    }
  }
  function hearingResult() {
    const { meeting } = view;
    const { detention, reason, points } = meeting.outcome;
    const returning = view.phase === "return";
    const action = button("continue", returning ? "Resume round" : detention === null ? "Continue" : "See result", "action");
    const ledger = hearingCounts(meeting.outcome) + sealedBallots(meeting.outcome);
    const detail = returning
      ? `<p>The same round is still paused. You can call another meeting after ${Math.ceil(view.cooldown)} seconds of active play.</p>${action}<details><summary>Read the sealed tally</summary>${ledger}</details>`
      : `${ledger}${action}`;
    show(
      returning ? "return" : "tally",
      `Meeting ${view.hearings.length} · clock paused`,
      returning ? "Back to work" : "The tally",
      `${hearingSource(meeting)}<p class="ballot-locked"><strong>Ballot locked: ${names(points[you])}</strong> · ${[you, ...others].filter((id) => meeting.participation[id]).length} of ${others.length + 1} counted</p><p class="note hearing-verdict"><strong>${reason}</strong></p>${guestRound?.applies(meeting.id) ? guestPanel() : ""}${detail}<p class="caution" data-hearing-error role="status"></p>`,
      true,
    );
  }
  function comparedVerdict(out, alternative) {
    const { detention, won } = alternative;
    if (detention === null) return "No detention. The same round would return to work, with no winner yet.";
    const person = detention === you ? "You" : names(detention);
    const prefix = detention === out.detention ? "No change: " : "";
    return `${prefix}${person} would go to detention. You’d${won === out.won ? " still" : ""} ${won ? "win" : "lose"}.`;
  }
  function ballotComparison(out) {
    const actual = out.points[you];
    const alternatives = out.alternatives.filter(({ target }) => target !== actual);
    const initial = alternatives.find(({ detention }) => detention !== out.detention) ?? alternatives[0];
    return `<section class="result-compare" aria-labelledby="result-compare-title">
      <h3 id="result-compare-title">Try a different vote</h3>
      <p class="hint">You voted <strong>${names(actual)}</strong>. Only your ballot changes; the other six votes stay sealed as cast.</p>
      <label for="alter">Vote instead for</label>
      <select id="alter">${list(alternatives, ({ target }) => `<option value="${target}"${target === initial.target ? " selected" : ""}>${names(target)}</option>`)}</select>
      <p id="change" role="status" aria-atomic="true">${comparedVerdict(out, initial)}</p>
    </section>`;
  }
  function nextMove(out) {
    for (let i = view.hearings.length - 1; i >= 0; i--) {
      const m = view.hearings[i];
      if (m.questioned || !m.claims.length) continue;
      const claim = m.lines[m.claims.find((index) => m.lines[index].kind === "direct") ?? m.claims[0]];
      const project = stations.find(({ id }) => id === claim.station);
      const place = project?.label ?? roomName(claim.room);
      return `<p>In meeting ${i + 1}, you could have questioned ${names(claim.seat)}’s claim${place ? ` about ${place}` : ""}. Ask what they actually saw. That can clarify the claim, but it doesn’t tell us how anyone would vote.</p>`;
    }
    if (view.side === "prank")
      return "<p>Doing a real job gives you cover. Before trying another prank, check who is close enough to see more than ordinary handling.</p>";
    if (!out.points && out.winner === "prank")
      return "<p>Use the Map to pick an unfinished project early. Check it in person for damage you can repair.</p>";
    return "<p>Compare the time and source of a claim with your notebook. Being near a mess isn’t the same as causing it.</p>";
  }
  function roundTimeline(events) {
    // The engine log includes attributed speech verbatim. Keep it in the
    // original discussion record, rather than relabeling those claims as facts.
    const claims = new Set();
    for (const meeting of view.hearings)
      for (const { seat, text } of meeting.lines) claims.add(`${names(seat)}: ${text}`);
    return `<ol class="chorus">${list(events.filter(({ text }) => !claims.has(text)), ({ time, text }) => `<li><span>${clock(time)}</span>${text}</li>`)}</ol>`;
  }
  function openRoundRecord(event) {
    const record = event.currentTarget;
    if (!record.open || !record.isConnected) return;
    record.removeEventListener("toggle", openRoundRecord);
    record.insertAdjacentHTML("beforeend", `<details><summary>Your private notebook</summary>${Notebook.pages(view)}</details>
      ${hearingHistory(true)}
      <details><summary>What really happened</summary>${roundTimeline(view.result.events)}</details>`);
    paintPortraits(record);
  }
  function ending() {
    const out = view.result;
    const lastBallot = out.points && view.hearings.at(-1).outcome;
    const winner = out.winner === "class" ? "Classmates win" : "Prankster wins";
    const reason = lastBallot
      ? `${names(out.detention)} led the last ballot with ${lastBallot.highest} votes.`
      : out.reason;
    const consequence = lastBallot ? out.reason : out.winner === "class"
      ? "Open House can go ahead. No one went to detention."
      : `${view.ready} of ${jobs().length} projects were ready. No one went to detention.`;
    show(
      "end",
      `Round receipt · ${clock(view.elapsed)} played`,
      winner,
      `<section class="result-receipt" aria-label="Round outcome">
        <div>
          <p class="result-personal" data-result-personal="${out.won ? "won" : "lost"}">You ${out.won ? "won" : "lost"} as ${view.side === "prank" ? "the prankster" : "a classmate"}.</p>
          <p data-result-reason>${reason}</p>
          <p data-result-consequence>${consequence}</p>
        </div>
        <div class="result-culprit" data-result-culprit>${portrait(out.prankster, out.detention === out.prankster ? "caught" : "happy")}<div><span>Prankster</span><strong>${names(out.prankster)}</strong></div></div>
      </section>
      <div class="result-actions">${button("again", "Play again", "action")}${button("lobby", "Change setup")}</div>
      ${guestMode ? `<p class="caution" data-guest-rematch-error role="status"></p>${guestPanel("result")}` : ""}
      ${lastBallot ? ballotComparison(out) : ""}
      <section class="result-next" aria-labelledby="result-next-title"><h3 id="result-next-title">Try next round</h3>${nextMove(out)}</section>
      <details class="result-record"><summary>Read the round record</summary></details>`,
      true,
    );
    content.querySelector(".result-record").addEventListener("toggle", openRoundRecord);
  }
  function navigate(action) {
    entranceTap = null;
    if (view.phase !== "roam" && view.phase !== "job" && lastEmergency?.system)
      Foley.stop(lastEmergency.system);
    if (view.phase !== "roam") clearHall();
    switch (view.phase) {
      case "meeting":
        hearing();
        playSound(action === "ring" ? "bell" : "call");
        break;
      case "guest":
        guestGate(true);
        void guestRound.meeting(table, view.meeting, refresh);
        break;
      case "sealing":
        guestGate(false);
        break;
      case "vote":
        ballot();
        playSound("paper");
        break;
      case "tally":
        hearingResult();
        playSound("lock");
        break;
      case "return":
        hearingResult();
        break;
      case "end":
        ending();
        playSound("end");
        break;
      case "roam":
        hide();
        break;
    }
  }
  function refresh(action) {
    const old = view;
    view = table.view();
    const transition = old.phase !== view.phase;
    if (transition) navigate(action);
    else if (action === "question") {
      const prompt = updateDiscussion();
      plain("hearing-step", "One last statement?");
      plain("hearing-guide", "You’ve asked your claim question. Add one follow-up or listen to finish the discussion.");
      focusVisible(content.querySelector(`[data-discussion-line="${prompt + 1}"]`));
    }
    syncHud();
    if (view.phase === "roam") {
      if (!action && !transition && old.route.length && !view.route.length) {
        const station = view.stations.find((s) => s.id === view.nearby);
        toast(station ? `${station.label} · ${view.actions[0]?.label ?? stationStatus(station)}` : "Arrived at the mark", 1900);
      }
      syncHall();
    } else if (view.phase === "job") syncWorkCard();
    syncNotices(transition);
    if (transition && action === "continue" && (view.phase === "roam" || view.phase === "job")) {
      previous = 0;
      playSound("return");
    }
  }
  function send(action) {
    if (document.hidden || pauseOnReturn) return false;
    const error = table.act(action);
    if (!error && (action.type === "work" || action.type === "counter")) showFirstProjectHint = false;
    if (!error && busy === "job") plain("job-receipt", "");
    refresh(error ? null : action.type);
    const hearingError = ["hearing", "vote", "tally", "return"].includes(busy) &&
      content.querySelector("[data-hearing-error]");
    if (hearingError) hearingError.textContent = error ?? "";
    else if (error) {
      if (busy === "job") plain("job-receipt", error);
      else if (view.phase === "roam") toast(error);
    }
    return !error;
  }
  const roomAtStation = (id) => locationName(stations.find((s) => s.id === id));
  function syncEmergency() {
    const emergency = view.emergency;
    const alert = $("emergency");
    alert.hidden = !emergency || view.phase !== "roam";
    $("objective").hidden = !!emergency || view.phase !== "roam";
    if (emergency) {
      const where = roomAtStation(emergency.station);
      const status = view.nearby === emergency.station ? "In reach" :
        routeStation === emergency.station ? "Walking" : "Go to repair";
      plain("emergency", `${emergency.system ? emergency.label : "Emergency"} · ${where}\nSign-offs paused · ${status}`);
      alert.title = emergency.label;
      alert.dataset.system = emergency.system ?? "project";
    }
    const plane = $("distraction");
    plane.hidden = !view.distraction || view.phase !== "roam";
    if (!plane.hidden) {
      plane.dataset.id = view.distraction.id;
      plain("distraction", `Clear paper plane · ${secondsLeft(view.distraction.until)}s`);
    }
  }
  function syncHud() {
    const player = me();
    const where = roomAt(player.x, player.y).name;
    if (lastLocation !== where) {
      plain("where", where);
      if (lastLocation && view.phase === "roam") announce(where);
      lastLocation = where;
    }
    if (!view.route.length) routeStation = null;
    syncEmergency();
    if (view.stations !== lastReady) {
      if (routeStation) destination = routeStation;
      else if (lastReady && !view.route.length && view.phase === "roam")
        destination = pickNext().id;
      plain("count", `${view.ready}/5 ready`);
      $("meter").innerHTML = list(
        jobs(),
        (s) => `<i class="${s.ready ? "done" : s.damaged ? "broken" : ""}"></i>`,
      );
      lastReady = view.stations;
    }
    const time = view.remaining === null ? "∞" : clock(Math.ceil(view.remaining));
    if ($("timer").lastElementChild.textContent !== time) {
      $("timer").lastElementChild.textContent = time;
      $("timer").classList.toggle("running-out", view.remaining !== null && view.remaining <= 20);
    }
    const picked = view.stations.find((s) => s.id === destination);
    if (picked) {
      const walking = routeStation === picked.id;
      const here = picked.id === view.nearby;
      const goal = `${picked.id}|${picked.ready}|${picked.damaged}|${!!walking}|${here}`;
      if (lastGoal !== goal) {
        lastGoal = goal;
        const verb =
          picked.kind === "bell"
            ? "Call the class"
            : picked.damaged
              ? picked.label + " needs repair"
              : picked.ready
                ? "Check " + picked.label
                : picked.name;
        plain("task-text", verb);
        const status = walking ? "Walking" : here ? "In reach" : "Tap to walk";
        plain("task-place", `${locationName(picked)} · ${status}`);
      }
    }
    const unseen = view.clues.length - viewed;
    $("unread").hidden = unseen === 0;
    plain("unread", String(unseen));
  }
  function matchesAction(action, data) {
    if (action.type === "plane")
      return data.use === "plane" && action.job === data.job && action.target === Number(data.target);
    if (action.type === "restore")
      return data.use === "restore" && action.token === data.token;
    return action.type === data.use && action.station === data.station &&
      action.stage === data.stage && String(action.incident ?? "") === (data.incident ?? "");
  }
  function syncHall() {
    syncEffects(hallEffects);
    const firstProject = showFirstProjectHint && view.actions.some((a) => a.type === "work" || a.type === "counter");
    const bellWait = view.nearby === "bell" ? Math.ceil(view.cooldown) : 0;
    let signature = `${firstProject}|${bellWait}|`;
    for (const action of view.actions)
      signature += `${action.type}:${action.station}:${action.incident ?? action.job ?? action.token ?? ""}:${action.stage ?? ""}:${action.label}|`;
    // An adjacent Report becoming legal must not replace or move a Repair
    // under a held finger. A changed incident or stage still invalidates it.
    const held = controlPress ?? spacePress;
    const keepingPress = held && nav.contains(held) &&
      view.actions.some((action) => matchesAction(action, held.dataset));
    if (signature !== lastAvailability && !keepingPress) {
      lastAvailability = signature;
      const active = nav.contains(document.activeElement) ? document.activeElement.dataset : null;
      nav.innerHTML = list(view.actions, (action, i) => {
        if (action.type === "plane")
          return `<button type="button" class="plane-action" data-use="plane" data-target="${action.target}" data-job="${action.job}">${action.label}<small>Paper plane · up to 5s</small></button>`;
        const hint = firstProject && i === 0;
        const shortcut = i === 0 && !hint ? "<kbd>E</kbd>" : "";
        const label = hint ? `<span>${action.label}<small>Tap or press E</small></span>` : action.label;
        const incident = (action.incident === undefined ? "" : ` data-incident="${action.incident}"`) +
          (action.stage ? ` data-stage="${action.stage}"` : "") +
          (action.token ? ` data-token="${action.token}"` : "");
        return `<button type="button" data-use="${action.type}" data-station="${action.station}"${incident} class="action ${action.type === "report" ? "go" : ""}">${shortcut}${symbol(stations.find((s) => s.id === action.station))}${label}</button>`;
      });
      if (!view.actions.length && bellWait > 0)
        nav.innerHTML = `<span class="notice">Bell in ${bellWait} s</span>`;
      if (active) {
        const index = view.actions.findIndex((action) => matchesAction(action, active));
        (nav.children[index] ?? world).focus({ preventScroll: true });
      }
      if (view.actions.length) {
        const labels = view.actions.map((action) => action.label).join(", ");
        announce(`Nearby: ${labels}${firstProject ? ". Use the button, or press E for the first action." : ""}`);
      }
    }
    if (view.elapsed - clockStart > ticket) $("live-message").hidden = true;
  }
  let lastEmergency = null;
  function syncNotices(transition) {
    const receipt = view.receipt;
    const newReceipt = receipt && receipt.id !== lastReceipt?.id;
    const message = newReceipt ? receipt.text : view.message !== lastMessage ? view.message : "";
    let clue;
    if (view.clues.length !== lastClue) {
      for (let i = view.clues.length - 1; i >= lastClue; i--) {
        if (view.clues[i].section === "firsthand") {
          clue = view.clues[i];
          break;
        }
      }
      lastClue = view.clues.length;
    }
    lastMessage = view.message;
    lastReceipt = receipt;
    // Workshop exposes at most one incident, and only while the pupil can
    // perceive it. Its warning and confirmed effect share an id, not a stage.
    const effect = view.effects[0];
    const signal = effect ? `${effect.id}/${effect.stage}` : null;
    if (localSound && signal !== lastSignal) {
      Foley.stop(localSound);
      localSound = null;
    }
    if (view.phase !== "roam" && view.phase !== "job") return;
    const emergency = view.emergency;
    if (lastEmergency !== emergency) {
      const prior = lastEmergency;
      if (prior?.system) Foley.stop(prior.system);
      lastEmergency = emergency;
      if (prior && !emergency && !newReceipt) {
        const recovery = prior.system === "lights" ? "Power restored" :
          prior.system === "alarm" ? "Alarm reset" : `${roomAtStation(prior.station)} repaired`;
        const status = `${recovery} · sign-offs resumed.`;
        if (view.phase === "roam") toast(status, 3000);
        else plain("job-receipt", status);
      }
      if (emergency) {
        const alert = `${emergency.label}. Sign-offs paused. Go to ${roomAtStation(emergency.station)} to repair.`;
        announce(alert);
        if (emergency.system) {
          playSound(emergency.system);
          if (view.phase === "roam") toast(alert, 3200);
          else plain("job-receipt", alert);
          return;
        }
      }
    }
    const observed = !transition && clue;
    const disclosed = effect && signal !== lastSignal;
    const text = message || observed?.text || (disclosed ? effect.label : "");
    if (text) {
      if (view.phase === "job") plain("job-receipt", text);
      else toast(text, 4600);
    }
    if (disclosed) {
      lastSignal = signal;
      const { kind } = stations.find((station) => station.id === effect.station);
      localSound = effect.stage === "tell" ? "tell" : effect.cue ?? localSounds[kind];
      playSound(localSound);
    } else if (newReceipt && receipt.kind) playSound(receipt.kind);
    else if (observed && !message) playSound("notebook");
  }
  function leaveWindow() {
    if (busy === "job") stopWork();
    else if (busy === "role") welcome();
    else if (busy === "credits" && table && !view) {
      roleSlip();
      content.querySelector("[data-command=credits]").focus();
    } else if (!["hearing", "guest", "sealing", "vote", "tally", "return", "end"].includes(busy)) hide(true);
  }
  modal.addEventListener("cancel", (e) => {
    e.preventDefault();
    leaveWindow();
  });
  document.addEventListener("change", (e) => {
    if (e.target.name === "side") {
      plain("goal-text", copy[side()]);
      playSound("tick");
    }
    if (e.target.id === "alter" && busy === "end") {
      const out = view.result;
      const alternative = out.alternatives.find(({ target }) => target === +e.target.value);
      plain("change", comparedVerdict(out, alternative));
    }
  });
  function use(action, event) {
    if (!action || busy || view?.phase !== "roam") return;
    if (!send(action)) return;
    if (action.type === "work" || action.type === "counter" || action.type === "restore") {
      if (event) rememberEntrance(event);
      playSound("paper");
    } else if (event && (action.type === "ring" || action.type === "report")) {
      rememberEntrance(event, true);
    }
  }
  function commitChoice(choice) {
    if (busy !== "job") return;
    const action = view.job.choices.find((option) => option.choice === choice);
    if (action && send(action)) playSound("select");
  }
  function rememberEntrance(event, shield = false) {
    entranceTap = event.detail
      ? { time: event.timeStamp, x: event.clientX, y: event.clientY, shield }
      : null;
  }
  function repeatsEntrance(event) {
    return (
      entranceTap &&
      event.timeStamp - entranceTap.time < 450 &&
      Math.hypot(event.clientX - entranceTap.x, event.clientY - entranceTap.y) < 18
    );
  }
  // A coworker can change the puzzle while its DOM buttons stay mounted.
  // Keep the board token from the beginning of the gesture, not its release.
  let pointerStep, spaceStep;
  function staleBoard(event, control, step) {
    if (!control?.hasAttribute("data-chore-control") || step === view?.job?.id) return false;
    event.preventDefault();
    event.stopPropagation();
    plain("job-receipt", "The work changed. Check the new position and try again.");
    announce($("job-receipt").textContent);
    return true;
  }
  // An activation must start on the same enabled control it finishes on.
  document.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !event.isPrimary) return;
    controlPress = null;
    pointerStep = view?.job?.id;
    if (entranceTap?.shield && repeatsEntrance(event)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    controlPress = event.target.closest("button");
    if (controlPress?.disabled || controlPress?.getAttribute("aria-disabled") === "true") controlPress = null;
  }, true);
  document.addEventListener("pointerup", (event) => {
    if (event.isPrimary && controlPress &&
        !controlPress.contains(document.elementFromPoint(event.clientX, event.clientY))) controlPress = null;
  }, true);
  document.addEventListener("pointercancel", (event) => {
    if (event.isPrimary) controlPress = null;
  }, true);
  document.addEventListener("click", (event) => {
    const b = event.target.closest("button");
    const repeated = event.detail && repeatsEntrance(event);
    const shield = entranceTap?.shield;
    const freshPress = controlPress === b;
    controlPress = null;
    if (event.detail && freshPress && staleBoard(event, b, pointerStep)) return;
    if (!shield) entranceTap = null;
    if ((repeated && (shield || b)) ||
        (event.detail && b && !freshPress)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    entranceTap = null;
  }, true);
  document.addEventListener("click", (event) => {
    const b = event.target.closest("button");
    if (!b || !b.isConnected || b.disabled) return;
    const d = b.dataset;
    if (d.use) return use(view?.actions.find((action) => matchesAction(action, d)), event);
    if (d.commit) return commitChoice(d.commit);
    if (d.sabotage && busy === "map") {
      const action = view.sabotages.find((option) => option.system === d.sabotage);
      if (action) {
        hide();
        send(action);
        rememberEntrance(event, true);
      }
      return;
    }
    if (d.destination) {
      gotoStation(d.destination);
      rememberEntrance(event, true);
      return;
    }
    if (d.question !== undefined) return question(+d.question, event);
    if (d.choice !== undefined) {
      if ((busy !== "hearing" && busy !== "vote") || selected === +d.choice) return;
      controlPress = null;
      selected = +d.choice;
      direction();
      if (view.phase === "vote") {
        rememberEntrance(event, true);
        focusVisible(content.querySelector("[data-command=lock]"));
      }
      playSound("select");
      return;
    }
    if (d.verb) {
      if (busy !== "hearing" || view.phase !== "meeting" || statement === d.verb) return;
      statement = d.verb;
      direction();
      playSound("select");
      return;
    }
    const page = busy;
    switch (d.command ?? b.id) {
      case "host-guest":
        if (document.hidden || startButton.disabled || table || busy) return;
        void hostGuestMeeting($("guest-mode").value, false, b);
        break;
      case "start":
        if (document.hidden || startButton.disabled || table || busy) return;
        deal();
        roleSlip();
        playSound("paper");
        break;
      case "ready":
      case "again": {
        const replay = d.command === "again";
        if (document.hidden || busy !== (replay ? "end" : "role") || openingGuestRoom) return;
        if (replay && guestMode) {
          void hostGuestMeeting(guestMode, true, b);
          return;
        }
        if (replay) deal();
        beginRound(replay || roleSlipRematch);
        playSound("select");
        break;
      }
      case "pause":
        pause();
        break;
      case "resume":
      case "close":
        leaveWindow();
        break;
      case "leave":
        show(
          "leave",
          "Round paused",
          "Leave this class?",
          `<p>This discards the current round and notes.</p><div class="buttons">${button("lobby", "Leave round", "danger")}${button("resume", "Keep playing")}</div>`,
        );
        break;
      case "lobby": {
        const setup = busy === "end";
        welcome(setup);
        break;
      }
      case "cancel":
        stopWork();
        break;
      case "respond": {
        const alert = view?.emergency;
        if (!alert || (busy && busy !== "job")) return;
        if (busy === "job" && !stopWork()) return;
        gotoStation(alert.station);
        world.focus({ preventScroll: true });
        break;
      }
      case "clear":
        if (!busy && d.id && send({ type: "clear", id: d.id })) world.focus({ preventScroll: true });
        break;
      case "map":
        drawMap();
        break;
      case "guide":
        gotoStation(destination);
        break;
      case "notes":
        notes();
        break;
      case "help":
        help();
        if (!page && !view) opener = b;
        break;
      case "credits":
        credits();
        if (!page && !view) opener = b;
        break;
      case "submit":
        reply(false, event);
        break;
      case "pass":
        reply(true, event);
        break;
      case "lock":
        lockBallot(event);
        break;
      case "continue":
        if ((busy === "tally" || busy === "return") &&
            send({ type: "continue", hearing: view.meeting.id, phase: busy }))
          rememberEntrance(event, true);
        break;
      case "sound":
        setSound(!sound);
        rememberEntrance(event);
        break;
      case "motion":
        setMotion(!motion);
        b.textContent = motion ? "Motion on" : "Motion off";
        rememberEntrance(event);
        break;
      case "sound-toggle":
        setSound(!sound);
        b.textContent = soundLabel();
        rememberEntrance(event);
        break;
    }
    if (busy !== page) rememberEntrance(event, true);
  });
  world.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !event.isPrimary || view?.phase !== "roam" || busy) return;
    if (entranceTap) {
      const repeated = repeatsEntrance(event);
      entranceTap = null;
      if (repeated) return;
    }
    const p = SchoolView.locate(event.clientX, event.clientY);
    const s = SchoolView.pointedStation(p, view.cart);
    if (!Walk.sight(me(), s ?? p)) {
      stopRoute();
      toast("A wall blocks that tap. Choose a route on the map.");
      return;
    }
    if (s) gotoStation(s.id);
    else {
      world.focus({ preventScroll: true });
      walkTo(p);
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.repeat && event.target.closest("button"))
      event.preventDefault();
    // Enter activates on press; Space must finish on the control that was pressed.
    if (event.key === " ") {
      const b = event.target.closest("button");
      if (!event.repeat) {
        spacePress = b?.disabled ? null : b;
        spaceStep = view?.job?.id;
      } else if (b && b !== spacePress) event.preventDefault();
    }
    if (
      !view ||
      busy ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.target.closest("input,select,textarea")
    )
      return;
    if (moves.down(event)) return;
    if (event.repeat) return;
    if (event.key === "?") {
      event.preventDefault();
      help();
      return;
    }
    switch (event.code) {
      case "KeyE": {
        const act = view.actions[0];
        if (act) use(act);
        else if (view.nearby) {
          const s = view.stations.find((s) => s.id === view.nearby);
          toast(`${s.label} · ${stationStatus(s)}`);
        } else toast("Walk up to a project or choose one on the map.");
        break;
      }
      case "KeyM":
        drawMap();
        break;
      case "KeyN":
        notes();
        break;
      case "Escape":
      case "KeyP":
        event.preventDefault();
        pause();
        break;
    }
  });
  document.addEventListener("keyup", (event) => {
    if (event.key !== " ") return;
    const b = event.target.closest("button");
    if (b && b !== spacePress) event.preventDefault();
    else staleBoard(event, b, spaceStep);
    spacePress = null;
  }, true);
  function inactive() {
    resetInput();
    controlPress = null;
    spacePress = null;
    if (view?.route.length && view.phase === "roam") {
      stopRoute();
      toast("Route cancelled · choose a destination to continue.");
      syncHud();
    }
    entranceTap = null;
    Foley.clear();
    previous = 0;
    if (view?.phase === "roam" && !busy) pause();
    else if (view?.phase === "job") pauseOnReturn = true;
  }
  window.addEventListener("blur", inactive);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) inactive();
    else if (document.hasFocus()) {
      previous = 0;
      pauseOnReturn = false;
    }
  });
  window.addEventListener("focus", () => {
    previous = 0;
    pauseOnReturn = false;
  });
  function loop(now) {
    const dt = previous ? Math.min(0.1, (now - previous) / 1000) : 0;
    previous = now;
    const paused = document.hidden || pauseOnReturn || !!(busy && busy !== "job");
    if (!paused) {
      wallTime += dt;
      if (view) {
        const input = moves.read();
        const moving = input.x || input.y;
        const steps = Math.ceil(dt / 0.025);
        for (let i = 0; i < steps; i++) table.tick(dt / steps, input);
        refresh();
        if (steps && view.phase === "roam") {
          const stuck = !!moving && !me().walking;
          if (stuck && !blocked) toast("Blocked · try another direction", 1450);
          blocked = stuck;
        }
      }
    }
    SchoolView.render(view, destination, motion ? wallTime : 0, dt, motion, paused);
    requestAnimationFrame(loop);
  }
  // First paint is ordinary HTML. A usable canvas, not a font download or
  // audio permission, is the last prerequisite for starting a round.
  requestAnimationFrame(() => {
    try {
      SchoolView.prepare();
      SchoolView.render(null, null, 0, 0, motion, false);
      if (!Arrival.ready()) return;
      void DetentionGuest.setup();
    } catch (error) {
      Arrival.failed();
      console.error("Could not prepare the school", error);
      return;
    }
    requestAnimationFrame(loop);
  });
})();
