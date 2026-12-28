globalThis.DetentionGuest = (() => {
  "use strict";

  const hosted = location.protocol === "http:" && location.hostname === "127.0.0.1" && location.pathname === "/detention/";
  const invite = hosted && location.hash.startsWith("#bagle=") ? location.hash : "";
  const isGuest = Boolean(invite || (hosted && location.hash === "#guest"));
  const gameId = "detention", rules = "plurality-7-v1", guestSeat = 1;
  const firstSeats = [1, 2, 3, 5, 6, 7];
  const $ = (id) => document.getElementById(id);
   const name = (seat) => seat === 4 ? "Host player" : seat ? Campus.seats[seat].name : "Skip";
  const choiceId = (seat) => seat ? `seat-${seat}` : "skip";
  const point = (choice) => choice === "skip" ? 0 : /^seat-[1-7]$/.test(choice) ? Number(choice[5]) : NaN;
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const attempt = (request) => request.catch(() => undefined);
  const hash = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  const commitment = (value) => typeof value === "string" && /^(0|[1-9][0-9]{0,76})$/.test(value);
  const modeName = { free: "Free", local: "Local proof", testnet: "Testnet certificate" };
  const fallback = {
    revoked: "Rue was returned to the bot. Her original local ballot counted.",
    disconnected: "The guest disconnected. Rue’s original local ballot counted.",
    timeout: "The guest’s time expired. Rue’s original local ballot counted.",
    "game-rejected": "The game rejected the guest ballot. Rue’s original local ballot counted.",
    unavailable: "The guest decision could not be confirmed. Rue’s original local ballot counted.",
  };
  let kit, previousRoom;

  function element(tag, text) {
    const item = document.createElement(tag);
    if (text !== undefined) item.textContent = text;
    return item;
  }
  function link(text, href, example) {
    const item = element("a", text);
    item.href = href;
    if (example) {
      item.target = "_blank";
      item.rel = "noopener noreferrer";
    }
    return item;
  }
  function control(text, id, run, disabled = false) {
    const button = element("button", text);
    button.type = "button";
    button.id = id;
    button.disabled = disabled;
    button.addEventListener("click", run);
    return button;
  }
  function references(rows) {
    return rows.flatMap(([label, value]) => [element("dt", label), element("dd", value)]);
  }
  function signerUrl(value) {
    if (typeof value !== "string") return null;
    const url = new URL(value, location.origin);
    return url.origin === location.origin && url.pathname === "/bagle/sign" && !url.search &&
      /^#bagle-sign=[0-9a-f]{64}$/.test(url.hash) ? url.href : null;
  }
  async function bounded(request, ms = 1000) {
    let timer;
    try {
      return await Promise.race([attempt(request), new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  function hostRound(room, lease, mode) {
    let closed = false;
    let hearing, reopenFinal, seal, sealHash, signing, supporter, download;
     let controller = "Local bot · waiting for a guest to claim Rue’s seat";
     let stage = "invite", detail = "", revoked = false, revokeRequest;
     let claimed = false, disconnected = false;
 
     async function watchInvite() {
       while (!closed && stage === "invite" && !revoked && !disconnected) {
         await pause(500);
         if (closed || stage !== "invite" || revoked || revokeRequest) continue;
         const status = await attempt(room.status(lease));
         if (!status || closed || stage !== "invite" || revokeRequest || revoked) continue;
         if (status.reason === "disconnected") {
           disconnected = true;
           controller = "Guest left · Rue’s original local ballot will count";
         } else if (status.claimed && !claimed) {
           claimed = true;
           controller = "Guest joined · Rue’s ballot is reserved";
         } else continue;
         render();
       }
     }
     void watchInvite();

    function render() {
      const panel = $("guest-host-panel");
      if (!panel || closed) return;
      const panelKind = panel.dataset.panel;
      const label = hearing === undefined ? "Rue’s guest meeting" : `Meeting ${hearing} · Rue`;
      panel.replaceChildren(element("h2", `${label} · ${modeName[mode]}`));
      if (panelKind === "result" && hearing === undefined) {
        panel.append(element("p", "The round ended before Rue’s guest ballot opened."));
        return;
      }
      const status = element("p", controller);
      status.id = "guest-controller";
      status.setAttribute("role", "status");
      panel.append(status);
      if (stage === "invite" || stage === "waiting") {
         if (claimed && !disconnected && !revoked && !revokeRequest) {
           panel.append(control("Return seat to bot", "return-guest", revoke));
         } else if (!disconnected && !revoked && !revokeRequest) {
          const label = element("label", "Guest link · single use on this computer");
          const input = element("input");
          input.id = "guest-invite";
          input.spellcheck = false;
          input.value = lease.invite;
          input.readOnly = true;
          label.htmlFor = input.id;
          const actions = element("div");
          actions.className = "buttons";
          actions.append(link("Open guest tab", lease.invite, true), control("Copy guest link", "copy-guest", async () => {
            try {
              await navigator.clipboard.writeText(lease.invite);
              if (input.isConnected) status.textContent = "Guest link copied.";
            } catch {
              if (input.isConnected) {
                input.focus();
                input.select();
                status.textContent = "Use your browser’s Copy command to copy the selected link.";
              }
            }
          }), control("Return seat to bot", "return-guest", revoke));
          panel.append(label, input, actions);
        }
        if (stage === "waiting") panel.append(element("p", "The guest has 20 seconds. If they leave, time expires, or you return the seat to the bot, Rue’s original local ballot counts."));
        else panel.append(element("p", "Use the Map to walk to the Hall Bell. Ring it after its cooldown, then finish discussion. The guest controls only Rue’s ballot, not movement or private notes."));
      }
      if (detail) {
        const note = element("p", detail);
        note.id = "guest-host-status";
        note.setAttribute("role", "status");
        panel.append(note);
      }
      if (seal && (stage !== "uncertified" || sealHash)) {
        const record = element("dl");
        record.append(...references([["Context", seal.context], ["Rue’s seat-1 commitment", seal.commitments[0]]]));
        if (sealHash) record.append(...references([["Stellar testnet seal transaction", sealHash]]));
        record.id = "guest-host-reference";
        panel.append(record);
      }
      const actions = element("div");
      actions.className = "buttons";
      if (stage === "anchoring") {
        const signer = link("Open host signing tab", signing, true);
        signer.id = "guest-seal-sign";
        actions.append(signer);
      }
      if (panelKind === "sealing" && (stage === "anchoring" || stage === "uncertified")) {
        actions.append(control("Continue without certification", "guest-abandon", abandon));
      }
      if (supporter) {
        const buyer = link("Open supporter checkout", supporter, true);
        buyer.id = "guest-supporter";
        actions.append(buyer);
      }
      if (download) {
        const file = link("Download local proof", download);
        file.download = "detention-verdict.json";
        file.id = "guest-proof-download";
        actions.append(file);
      }
      if (actions.childElementCount) panel.append(actions);
    }
    function set(next, message) {
      stage = next;
      detail = message;
      render();
    }
    async function revoke() {
      if (closed || revoked || revokeRequest || !["invite", "waiting"].includes(stage)) return;
      detail = "Returning Rue’s seat to the bot…";
      revokeRequest = attempt(room.revoke(lease));
      render();
      if (await revokeRequest) {
        revoked = true;
        if (["invite", "waiting"].includes(stage)) {
          controller = "Local bot · Rue’s original ballot will count";
          detail = "Guest link revoked.";
        }
      } else if (["invite", "waiting"].includes(stage)) {
        detail = "The room did not confirm revocation. A ballot already sent may still be counted.";
      }
      revokeRequest = undefined;
      render();
    }
    async function acknowledge(table, proposal) {
      // Reconcile the acknowledged effect, never reapply the point to Bell.
      const id = proposal.submissionId;
      const accepted = table.guestSubmissionId(hearing) === id;
      const expected = accepted ? "accepted" : "rejected";
      const matches = (entry) => entry?.submissionId === id && entry.status === expected;
      if (matches(await bounded(room.acknowledge(id, accepted)))) return true;
      const current = await bounded(room.status(lease));
      if (matches(current)) return true;
      if (current?.status === "pending" && current.submissionId === id) {
        return matches(await bounded(room.acknowledge(id, accepted))) || matches(await bounded(room.status(lease)));
      }
      return false;
    }
    async function meeting(table, view, refresh) {
      hearing = view.id;
      const meetingId = String(hearing);
      const { revision, deadlineMs } = view;
      reopenFinal = () => {
        if (!closed && table.openFinalVote(hearing)) refresh();
      };
      set("waiting", "The school clock is paused until the first six ballots lock.");
      const ttlMs = deadlineMs - Date.now();
       let proposal, reason = revoked ? "revoked" : disconnected ? "disconnected" : "timeout", recorded = true;
       if (!revoked && !disconnected && ttlMs > 0) {
        const choices = Campus.seats.flatMap((seat, id) => seat && id !== guestSeat ? [choiceId(id)] : []);
        choices.push("skip");
        const observations = view.lines.slice(-128).map(({ seat, text }) => `${name(seat)}: ${text}`.slice(0, 512));
        proposal = await bounded(room.decide({ lease, meetingId, revision, ttlMs, choices, observations }), ttlMs);
        if (!proposal) {
          // If delivery failed, read the pending proposal; never launch another decision.
          if (proposal === undefined && Date.now() < deadlineMs) {
            proposal = await bounded(room.pending(lease), Math.max(0, deadlineMs - Date.now()));
          }
          if (!proposal) {
            const status = await bounded(room.status(lease));
            if (!status || status.status === "waiting" || status.status === "pending") {
              // Bell’s real-time cutoff is authoritative. Retire a still-open
              // lease or reject its late effect before using the local ballot.
              proposal = await bounded(room.pending(lease));
              if (!proposal) {
                recorded = Boolean(await bounded(room.revoke(lease)));
                if (!recorded) proposal = await bounded(room.pending(lease));
              }
            }
            reason = status?.reason ?? (revoked ? "revoked" : Date.now() >= deadlineMs ? "timeout" : "unavailable");
          }
        }
      }
      if (revokeRequest) await bounded(revokeRequest);
      if (closed) return;
      let counted = false;
      if (revoked) reason = "revoked";
      else if (proposal?.meetingId === meetingId && proposal.revision === revision && proposal.seat === guestSeat && proposal.generation === lease.generation) {
        counted = table.tryGuestPoint({ hearing, revision, submissionId: proposal.submissionId, target: point(proposal.choiceId) });
        reason = Date.now() >= deadlineMs ? "timeout" : "game-rejected";
      }
      if (!counted && !table.tryGuestPoint({ hearing, revision, submissionId: `local-${hearing}`, target: null })) return;
      controller = counted ? "Guest ballot counted." : fallback[reason] ?? fallback.unavailable;
      set("sealing", "The first six choices are fixed. The final ballot is still closed.");
      refresh();
      if (proposal) recorded = await acknowledge(table, proposal);
      if (closed) return;
      if (mode === "free") {
        set("locked", recorded ? "Six ballots locked by the game · no proof requested."
          : "Six ballots locked by the game. The room could not confirm the decision; no ballot was replaced after locking.");
        reopenFinal();
        return;
      }
      if (!recorded) {
        set("uncertified", "Not certified. The room could not reconcile the ballot effect. The game’s six choices will not change.");
        return;
      }
      const points = table.lockedPoints(hearing);
      if (!points) return;
      set("sealing", "Creating commitments for the first six ballots…");
      try {
        const ready = await room.seal({ meetingId, points: Object.fromEntries(firstSeats.map((seat, i) => [seat, points[i]])) });
        if (closed) return;
        if (!hash(ready.context) || !Array.isArray(ready.commitments) ||
            ready.commitments.length !== firstSeats.length || !ready.commitments.every(commitment)) {
          throw new Error("Invalid seal reference");
        }
        seal = ready;
        if (mode === "local") {
          set("locked", "Six locked · local commitments only. No ledger anchor or payment.");
          reopenFinal();
          return;
        }
        signing = signerUrl(seal.signerUrl);
        if (!signing) throw new Error("Missing host signing link");
        set("anchoring", "Waiting for the host to sign the seal and for Stellar testnet to confirm it. The final ballot stays closed.");
        await confirm(meetingId);
      } catch {
        if (!closed) set("uncertified", "Not certified. The six-ballot seal could not be prepared. The game’s choices will not change.");
      }
    }
    async function confirm(meetingId) {
      while (!closed && stage === "anchoring") {
        await pause(1500);
        if (closed || stage !== "anchoring") return;
        let result;
        try {
          result = await room.confirmSeal({ meetingId });
        } catch (error) {
          if (closed || stage !== "anchoring") return;
          if ([401, 403, 404, 409].includes(error.status)) {
            set("uncertified", "Not certified. The seal is no longer available for this meeting.");
            return;
          }
          const unavailable = "Seal confirmation is unavailable. You can wait or continue without certification.";
          if (detail !== unavailable) set("anchoring", unavailable);
          continue;
        }
        if (closed || stage !== "anchoring") return;
        if (result.confirmed === true && hash(result.hash)) {
          sealHash = result.hash;
          set("locked", "Six locked · confirmed on Stellar testnet before your final ballot.");
          reopenFinal();
          return;
        }
      }
    }
    function abandon() {
      if (closed || !["anchoring", "uncertified"].includes(stage)) return;
      set("uncertified", "Not certified. The final ballot proceeds without certification.");
      void attempt(room.abandon({ meetingId: String(hearing) }));
      reopenFinal();
    }
    async function prove({ id, outcome }) {
      if (closed || id !== hearing || !outcome || stage !== "locked" || mode === "free") return;
      const meetingId = String(id);
      set("proving", "Proving the game’s final result against the six locked ballots…");
      try {
        const proof = await room.prove({ meetingId, finalChoice: choiceId(outcome.points[4]), outcome: outcome.detention ?? 0 });
        if (closed) return;
        if (mode === "testnet") {
          supporter = signerUrl(proof.supporterUrl);
          if (!supporter) throw new Error("Missing supporter checkout link");
          set("proved", "Proof ready. A supporter can buy the testnet certificate. No payment or certification has been confirmed here.");
          return;
        }
        const record = { format: "bagle/verdict/v1", networkPassphrase: "local", contractId: "local", gameId,
          roomId: room.roomId, meetingId, rules, proof: proof.proof, publicSignals: proof.publicSignals };
        download = URL.createObjectURL(new Blob([JSON.stringify(record, null, 2) + "\n"], { type: "application/json" }));
        set("proved", "Local proof ready · no payment or ledger record. The proof checks the tally, not whether the host’s inputs were truthful.");
      } catch {
        if (!closed) set("uncertified", "Not certified. The proof could not be prepared. The game’s result stands.");
      }
    }
    return { render, meeting, prove, applies: (id) => hearing === undefined || id === hearing, async close() {
      closed = true;
      if (download) URL.revokeObjectURL(download);
      $("guest-host-panel")?.replaceChildren();
      await room.close();
    } };
  }

  async function open(mode) {
    if (previousRoom) await previousRoom.close();
    const room = await kit.createRoom({ gameId, rules, mode });
    previousRoom = room;
    try {
      return hostRound(room, await room.offer({ seat: guestSeat, controller: "guest" }), mode);
    } catch (error) {
      await attempt(room.close());
      throw error;
    }
  }

  async function setup() {
    if (!hosted) return;
    try {
      const capabilities = fetch("/bagle/v1/capabilities").then(async (response) => response.ok ? response.json() : null);
      const [client, modes] = await Promise.all([import("/bagle/client.mjs"), capabilities]);
      kit = client;
      const options = $("guest-mode").options;
      options[1].disabled = modes?.local !== true;
      options[2].disabled = modes?.testnet !== true;
      $("guest-capabilities").textContent = [
        modes?.local === true ? "" : "Local proof needs the matching prover and parameters.",
        modes?.testnet === true ? "" : "Testnet certificate needs the prover and a configured, owner-authorized testnet checkout.",
      ].filter(Boolean).join(" ");
      $("guest-setup").hidden = false;
      $("host-guest").disabled = false;
    } catch {
      // Standalone play does not depend on a room service.
      $("guest-setup").hidden = false;
      $("guest-setup-status").textContent = "Guest rooms are unavailable. You can still enter school offline.";
    }
  }

  async function runGuest() {
    history.replaceState(history.state, "", location.pathname + location.search + "#guest");
    document.body.dataset.screen = "guest";
    $("guest-screen").hidden = false;
    const title = $("guest-title"), status = $("guest-status"), error = $("guest-error");
    const form = $("guest-ballot"), leave = $("guest-disconnect"), lock = $("guest-lock");
    const choices = $("guest-choices"), discussion = $("guest-discussion");
    let guest, shown, active, attempted, stopped = false, firstReference;
    const turn = (view) => `${view.generation}:${view.turn}`;
    function page(key, heading, text) {
      if (shown === key) return;
      shown = key;
      title.textContent = heading;
      status.textContent = text;
      form.hidden = active === undefined;
      leave.hidden = key === "pending" || key === "accepted" || key === "closed";
      title.focus({ preventScroll: true });
    }
    function finish(heading, text) {
      stopped = true;
      active = undefined;
      page("closed", heading, text);
      leave.hidden = true;
      $("guest-home").hidden = false;
    }
    try {
      const client = await import("/bagle/client.mjs");
       guest = await client.joinSeat({ invite });
    } catch {
      finish("Guest seat unavailable", "This invite may already be claimed, expired, or closed. Ask the host for a fresh room invite.");
      return;
    }
    leave.hidden = false;
    leave.addEventListener("click", async () => {
      leave.disabled = true;
      try {
        await guest.disconnect();
        finish("You left Rue’s seat", "The guest lease closed. Rue’s bot takes back an uncast ballot.");
      } catch {
        if (!stopped) {
          error.textContent = "The room did not confirm that you left. Check the connection and try again.";
          leave.disabled = false;
        }
      }
    });
    form.addEventListener("change", () => { lock.disabled = false; });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const view = active;
      if (!view || leave.disabled) return;
      if (view.deadline <= Date.now()) {
        active = undefined;
        page("expired", "Time expired", "The school’s decision window closed before this ballot could be sent.");
        return;
      }
      const choice = new FormData(form).get("choice");
      if (!view.choices.includes(choice)) return;
      attempted = turn(view);
      active = undefined;
      page("pending", "Ballot sent", "The game is checking your ballot. Don’t send it again.");
      try {
        await guest.propose(view, choice);
      } catch {
        if (!stopped && shown === "pending") error.textContent = "Delivery wasn’t confirmed. Waiting for the room’s decision; your ballot won’t be resent.";
      }
    });
    while (!stopped) {
      try {
        const view = await guest.view();
        if (stopped) return;
        if (view.status === "accepted") {
          active = undefined;
          error.textContent = "";
          page("accepted", "Guest ballot counted", "The school counted your one ballot. The final ballot belongs to the host player.");
          if (commitment(view.commitment) && hash(view.context)) {
            firstReference ??= { submissionId: view.submissionId, commitment: view.commitment, context: view.context };
            const consistent = firstReference.submissionId === view.submissionId && firstReference.commitment === view.commitment && firstReference.context === view.context;
            const anchored = hash(view.sealHash);
            const evidence = [
              ["Accepted submission", firstReference.submissionId], ["Context", firstReference.context],
              ["Rue’s seat-1 commitment", firstReference.commitment],
            ];
            if (anchored && consistent) evidence.push(["Stellar testnet seal transaction", view.sealHash]);
            const anchor = !consistent ? "Commitment mismatch. Do not use this as evidence that your ballot was sealed."
              : anchored ? "The room checked that this same seat-1 commitment is in the confirmed Stellar testnet seal. Compare the reference and hash with the host’s."
              : "The room associated this commitment with your accepted ballot. No Stellar seal has been confirmed for it.";
            if ($("guest-anchor").textContent !== anchor || $("guest-evidence").lastElementChild?.textContent !== evidence.at(-1)[1]) {
              $("guest-anchor").textContent = anchor;
              $("guest-evidence").replaceChildren(...references(evidence));
            }
            $("guest-reference").hidden = false;
          }
        } else if (view.status === "rejected") {
          error.textContent = "";
          if (shown === "accepted") {
            finish("Guest meeting closed", "The game counted your ballot before the room closed.");
          } else {
             if (view.reason === "disconnected")
               finish("Ballot status unknown", "The room or guest lease closed before confirmation. Check with the host; don’t send another ballot.");
             else finish("Ballot not counted", fallback[view.reason] ?? "The guest seat is no longer available.");
          }
        } else if (view.status === "pending" || (Array.isArray(view.choices) && attempted === turn(view))) {
          active = undefined;
          page("pending", "Ballot sent", "Waiting for the game to check your ballot. It cannot be sent twice.");
        } else if (Array.isArray(view.choices) && view.deadline > Date.now()) {
          if (shown !== turn(view)) {
            active = view;
            lock.disabled = true;
            error.textContent = "";
            discussion.replaceChildren(...view.observations.map((text) => element("li", text)));
            choices.replaceChildren(...view.choices.map((choice) => {
              const label = element("label"), input = element("input");
              input.type = "radio";
              input.name = "choice";
              input.value = choice;
              label.append(input, name(point(choice)));
              return label;
            }));
            page(turn(view), "Cast Rue’s ballot", "You have one ballot: choose another pupil or Skip. If the time runs out or you leave, Rue’s original local ballot counts.");
          }
        } else {
          active = undefined;
          error.textContent = "";
          page("idle", "Waiting for Rue’s ballot", "The host rings the bell and ends discussion. You’ll have up to 20 seconds to vote; a missed ballot goes back to Rue’s local bot.");
        }
      } catch {
        if (!stopped) error.textContent = "Can’t reach the room. Checking again…";
      }
      if (!stopped) await pause(500);
    }
  }
  if (hosted) {
    addEventListener("hashchange", () => {
      if (location.hash.startsWith("#bagle=") || (isGuest && !location.hash)) location.reload();
    });
  }
  if (isGuest) void runGuest();

  return { isGuest, setup, open };
})();
