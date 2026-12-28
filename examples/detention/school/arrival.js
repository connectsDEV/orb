globalThis.Arrival = (() => {
  "use strict";

  const lobby = document.getElementById("lobby");
  const start = lobby.querySelector('[data-command="start"]');
  const status = document.getElementById("arrival-status");
  const cast = document.getElementById("arrival-cast");
  const sleeve = document.getElementById("arrival-photo-sleeve");

  function failed() {
    start.disabled = true;
    lobby.dataset.state = "failed";
    status.textContent = "Couldn’t open the school.";
    window.removeEventListener("error", bootError, true);
  }

  function bootError(event) {
    if (event instanceof ErrorEvent || event.target instanceof HTMLScriptElement) failed();
  }

  function ready() {
    if (lobby.dataset.state !== "preparing") return !start.disabled;
    const faces = document.createDocumentFragment();
    Campus.seats.forEach((seat, id) => {
      if (!seat) return;
      const pupil = document.createElement("li");
      const face = document.createElement("canvas");
      face.width = face.height = 100;
      face.setAttribute("aria-hidden", "true");
      face.getContext("2d").drawImage(SchoolView.portrait(id), 0, 0);
      const description = document.createElement("span");
      description.className = "sr";
      const human = id === Campus.you;
      if (human) pupil.className = "arrival-human";
      description.textContent = `, ${seat.species}, ${human ? "human player" : "local bot"}`;
      pupil.append(face, seat.name, description);
      faces.append(pupil);
    });
    cast.append(faces);
    sleeve.hidden = true;
    cast.hidden = false;
    lobby.dataset.state = "ready";
    start.disabled = false;
    status.textContent = "School is ready.";
    window.removeEventListener("error", bootError, true);
    return true;
  }

  window.addEventListener("error", bootError, true);
  start.disabled = true;
  lobby.dataset.state = "preparing";
  status.textContent = "Preparing the school…";
  return { ready, failed };
})();
