globalThis.Chores = (() => {
  "use strict";

  const { freeze } = Object;
  const pigments = {
    sun: { name: "Sun yellow", color: "#f7cb4d", mark: "☀" },
    sky: { name: "Sky blue", color: "#79c4e8", mark: "◆" },
    berry: { name: "Berry pink", color: "#f591aa", mark: "✿" },
  };
  const recipes = [
    { name: "Leaf green", color: "#8ccf87", drops: freeze(["sun", "sky"]) },
    { name: "Peach orange", color: "#ffaf76", drops: freeze(["sun", "berry"]) },
    { name: "Lilac purple", color: "#bf9de2", drops: freeze(["sky", "berry"]) },
  ];
  const pigmentIds = Object.keys(pigments);
  const flaskColors = ["#80d9c8", "#a7a5ee", "#f1b76e"];
  const bookStyles = ["#eea46f", "#75b9b6", "#df8f96", "#9bace3"];
  const bookOrders = [
    [2, 4, 1, 3],
    [3, 1, 4, 2],
    [4, 1, 2, 3],
    [3, 4, 2, 1],
    [4, 3, 1, 2],
    [2, 3, 4, 1],
  ];
  const shapes = {
    circle: { name: "Circle", mark: "●", color: "#f7c55f" },
    diamond: { name: "Diamond", mark: "◆", color: "#a6e0cd" },
    star: { name: "Star", mark: "★", color: "#f5aebc" },
    triangle: { name: "Triangle", mark: "▲", color: "#c4b2ed" },
  };
  const shapeIds = Object.keys(shapes);
  const sproutArt = `<svg class="chore-sprout" viewBox="0 0 64 65" aria-hidden="true" focusable="false">
    <path class="chore-stem" d="M32 47V17M32 36l-9-8m9-3 8-8"/>
    <path class="chore-leaves" d="M27 34C12 37 8 26 9 20c9-1 19 3 18 14Zm8-9C33 14 42 8 53 9c1 8-6 17-18 16Z"/>
    <path class="chore-pot-rim" d="M13 41h38v8H13z"/>
    <path class="chore-pot-body" d="m16 49 4 14h24l4-14Z"/>
    <path class="chore-pot-shine" d="m23 52 2 7"/>
  </svg>`;

  function numbered(prefix, count) {
    return freeze(Array.from({ length: count }, (_, slot) => `${prefix}-${slot + 1}`));
  }

  const empty = freeze([]);
  const puzzles = {
    paint: {
      controls: freeze([...pigmentIds.map((id) => `pigment-${id}`), "mix"]),
      start(pick) {
        const { name, color, drops } = recipes[pick(recipes.length)];
        return { recipe: drops, recipeName: name, recipeColor: color, selected: empty };
      },
      press(board, slot) {
        const id = pigmentIds[slot];
        if (id === undefined) {
          if (board.selected.length === board.recipe.length && board.recipe.every((drop) => board.selected.includes(drop))) {
            return { solved: true, note: `${board.recipeName} mixed!` };
          }
          return { note: "Pick just the two pigments on the recipe card. Tap again to remove one.", cue: "tick" };
        }
        const adding = !board.selected.includes(id);
        const selected = freeze(adding ? [...board.selected, id] : board.selected.filter((drop) => drop !== id));
        return { selected, note: `${pigments[id].name} ${adding ? "added" : "removed"}.`, cue: "scribble" };
      },
      next({ selected, recipe }) {
        const id = selected.find((drop) => !recipe.includes(drop)) ?? recipe.find((drop) => !selected.includes(drop));
        return id ? `pigment-${id}` : "mix";
      },
      draw: drawPaint,
    },
    science: {
      controls: numbered("flask", flaskColors.length),
      start(pick) {
        const first = pick(3);
        const direction = pick(2) ? 1 : 2;
        const targets = freeze([first + 1, ((first + direction) % 3) + 1, ((first + direction * 2) % 3) + 1]);
        return { targets, levels: freeze([0, 0, 0]) };
      },
      press(board, slot) {
        const level = (board.levels[slot] + 1) % 4;
        const levels = freeze(board.levels.with(slot, level));
        if (levels.every((value, i) => value === board.targets[i])) {
          return { levels, solved: true, note: "All three flasks match!" };
        }
        const target = board.targets[slot];
        return {
          levels,
          note: `Flask ${slot + 1}: ${level} of ${target}${level === target ? " — ready" : ""}.`,
          cue: level === 0 ? "drain" : "drop",
        };
      },
      next({ controls, levels, targets }) {
        return controls[levels.findIndex((level, slot) => level !== targets[slot])];
      },
      draw: drawScience,
    },
    plants: {
      controls: numbered("pot", 4),
      start(pick) {
        const first = pick(4);
        const second = (first + 1 + pick(3)) % 4;
        const pots = freeze(Array.from({ length: 4 }, (_, slot) => slot === first || slot === second ? "dry" : "damp"));
        return { pots };
      },
      press(board, slot) {
        if (board.pots[slot] !== "dry") return { note: `Pot ${slot + 1} is already damp.`, cue: "tick" };
        const pots = freeze(board.pots.with(slot, "watered"));
        return pots.includes("dry")
          ? { pots, note: "One dry pot left.", cue: "water" }
          : { pots, solved: true, note: "Both dry sprouts perked up!" };
      },
      next({ controls, pots }) {
        return controls[pots.indexOf("dry")];
      },
      draw: drawPlants,
    },
    books: {
      controls: numbered("book", bookStyles.length),
      start(pick) {
        return { order: freeze(bookOrders[pick(bookOrders.length)]), selected: null };
      },
      press(board, slot) {
        const { order, selected } = board;
        if (selected === slot) return { selected: null, note: "Book set back down.", cue: "paper" };
        if (selected === null) {
          return { selected: slot, note: `Size ${order[slot]} picked up. Choose a book to swap with.`, cue: "paper" };
        }
        const swapped = order.slice();
        swapped[selected] = order[slot];
        swapped[slot] = order[selected];
        freeze(swapped);
        return swapped.every((height, i) => height === i + 1)
          ? { order: swapped, selected: null, solved: true, note: "Books lined up from shortest to tallest!" }
          : { order: swapped, selected: null, note: "Books swapped.", cue: "paper" };
      },
      next({ controls, order, selected }) {
        if (selected === null) return controls[order.findIndex((height, slot) => height !== slot + 1)];
        return controls[order.indexOf(selected + 1)];
      },
      draw: drawBooks,
    },
    music: {
      controls: freeze(shapeIds.map((id) => `chime-${id}`)),
      start(pick) {
        let slot = pick(shapeIds.length);
        const pattern = [shapeIds[slot]];
        while (pattern.length < 4) {
          slot = (slot + pick(shapeIds.length - 1) + 1) % shapeIds.length;
          pattern.push(shapeIds[slot]);
        }
        return { pattern: freeze(pattern), step: 0 };
      },
      press({ pattern, step }, slot) {
        const expected = pattern[step];
        if (expected !== shapeIds[slot]) return { note: `Next: ${shapes[expected].name}.`, cue: "practice" };
        const next = pattern[step + 1];
        return next
          ? { step: step + 1, note: `${shapes[expected].name} matched. Next: ${shapes[next].name}.`, cue: "practice" }
          : { step: step + 1, solved: true, note: "Pattern played!" };
      },
      next({ pattern, step }) {
        return `chime-${pattern[step]}`;
      },
      draw: drawMusic,
    },
  };

  const directions = ["left", "right", "up", "down"];
  const opposite = { left: "right", right: "left", up: "down", down: "up" };
  const corners = ["Top left", "Top right", "Bottom left", "Bottom right"];
  const tagIds = Object.freeze(["circle", "triangle", "square"]);
  const tagShapes = { ...shapes, square: { name: "Square", mark: "■" } };
  const flow = ["Shut", "Drip", "Mist"];
  const library = [
    { id: "nature", title: "All About Ferns", shelf: "Nature", color: "#75b9b6" },
    { id: "stories", title: "The Fox and the Lantern", shelf: "Stories", color: "#eea46f" },
    { id: "space", title: "A Map of the Moon", shelf: "Space", color: "#9bace3" },
  ];

  function rotated(items, shift) {
    return freeze(items.map((_, i) => items[(i + shift) % items.length]));
  }

  function tuning(pitch) {
    if (!pitch) return "On pitch";
    return `${Math.abs(pitch)} ${Math.abs(pitch) === 1 ? "notch" : "notches"} ${pitch < 0 ? "below" : "above"} the mark`;
  }

  const finishes = {
    paint: {
      controls: freeze(directions.map((direction) => `align-${direction}`)),
      prompt: "Square the poster. Nudge each corner against its offset to meet the dashed guide.",
      start(pick, board) {
        return { offsets: rotated(directions, pick(4)), corner: 0, recipeColor: board.recipeColor };
      },
      next({ offsets, corner }) {
        return `align-${opposite[offsets[corner]]}`;
      },
      press({ offsets, corner }, slot) {
        const offset = offsets[corner];
        if (directions[slot] !== opposite[offset]) {
          return { note: `${corners[corner]} is still too far ${offset}. Nudge it toward the guide.`, cue: "tick" };
        }
        return corner + 1 === corners.length
          ? { corner: corner + 1, solved: true, note: "All four corners meet their guides. Poster aligned!" }
          : { corner: corner + 1, note: `${corners[corner]} aligned.`, cue: "scribble" };
      },
      draw: drawFinishPaint,
    },
    science: {
      controls: numbered("tag-flask", flaskColors.length),
      prompt: "Hang the loose tag on the flask with the same etched shape.",
      start(pick) {
        return { sockets: tagIds, tags: rotated(tagIds, 1 + pick(2)), tagged: 0 };
      },
      next({ sockets, tags, tagged }) {
        return this.controls[sockets.indexOf(tags[tagged])];
      },
      press({ sockets, tags, tagged }, slot) {
        if (sockets[slot] !== tags[tagged]) {
          return { note: `Flask ${slot + 1} has a ${tagShapes[sockets[slot]].name.toLowerCase()} etching. That tag doesn't match.`, cue: "tick" };
        }
        return tagged + 1 === tags.length
          ? { tagged: tagged + 1, solved: true, note: "All three flasks have the right tags!" }
          : { tagged: tagged + 1, note: `Flask ${slot + 1} tagged.`, cue: "paper" };
      },
      draw: drawFinishScience,
    },
    plants: {
      controls: freeze([...numbered("outlet", 3), "test-outlets"]),
      prompt: "Turn each valve to the flow its tray needs, then test the outlets.",
      start(pick) {
        const mist = pick(3);
        return { flows: freeze([0, 0, 0]), requiredFlows: freeze([1, 1, 1].with(mist, 2)) };
      },
      next({ flows, requiredFlows }) {
        const slot = flows.findIndex((value, i) => value !== requiredFlows[i]);
        return this.controls[slot === -1 ? flows.length : slot];
      },
      press({ flows, requiredFlows }, slot) {
        if (slot === flows.length) {
          const wrong = flows.findIndex((value, i) => value !== requiredFlows[i]);
          return wrong === -1
            ? { solved: true, note: "Water reaches every tray at the right flow!" }
            : { note: `Test stopped: outlet ${wrong + 1} is set to ${flow[flows[wrong]]}, but its tray needs ${flow[requiredFlows[wrong]]}.`, cue: "tick" };
        }
        const value = (flows[slot] + 1) % flow.length;
        return {
          flows: freeze(flows.with(slot, value)),
          note: `Outlet ${slot + 1}: ${flow[value]}${value === requiredFlows[slot] ? " — matches the tray" : ""}.`,
          cue: "tick",
        };
      },
      draw: drawFinishPlants,
    },
    books: {
      controls: freeze([...numbered("cart-book", library.length), ...library.map(({ id }) => `shelf-${id}`)]),
      prompt: "Pick up a book from the cart, then park it on the shelf for its subject.",
      start(pick) {
        return { cart: rotated([0, 1, 2], pick(3)), carried: null };
      },
      available({ cart }, previous) {
        if (!previous) return this.controls;
        if (cart === previous.cart) return previous.controls;
        return freeze(this.controls.filter((_, slot) => slot >= cart.length || cart[slot] !== null));
      },
      next({ cart, carried }) {
        const slot = carried === null ? cart.findIndex((book) => book !== null) : cart.length + cart[carried];
        return this.controls[slot];
      },
      press({ cart, carried }, slot) {
        if (slot < cart.length) {
          return slot === carried
            ? { carried: null, note: "Book back on the cart.", cue: "paper" }
            : { carried: slot, note: `Holding ${library[cart[slot]].title}. Choose a shelf.`, cue: "paper" };
        }
        const shelf = library[slot - cart.length];
        if (carried === null) return { note: "Pick up a book first.", cue: "tick" };
        const book = library[cart[carried]];
        if (book !== shelf) return { note: `${book.title} doesn't belong under ${shelf.shelf}. Still holding it.`, cue: "tick" };
        const parked = freeze(cart.with(carried, null));
        const done = parked.every((item) => item === null);
        return {
          cart: parked, carried: null, solved: done,
          note: done ? "All three books are on their shelves!" : `${book.title} parked under ${shelf.shelf}.`,
          cue: "paper",
        };
      },
      draw: drawFinishBooks,
    },
    music: {
      controls: freeze(["tune-lower", "tune-raise", "test-striker"]),
      prompt: "Raise or lower the striker one notch at a time. Strike it when the needle meets the centre mark.",
      start(pick) {
        return { pitch: pick(2) ? 2 : -2 };
      },
      next({ pitch }) {
        return this.controls[pitch === 0 ? 2 : pitch < 0 ? 1 : 0];
      },
      press({ pitch }, slot) {
        if (slot === 2) {
          return pitch === 0
            ? { solved: true, note: "Striker tested on pitch. Ready to rehearse!", cue: "practice" }
            : { note: `Not tuned yet: ${tuning(pitch).toLowerCase()}.`, cue: "tick" };
        }
        const adjusted = Math.max(-3, Math.min(3, pitch + (slot === 0 ? -1 : 1)));
        return {
          pitch: adjusted,
          note: adjusted === pitch ? "That's the end of the tuning scale." : `${tuning(adjusted)}.`,
          cue: "tick",
        };
      },
      draw: drawFinishMusic,
    },
  };

  function finishView(finish, board, previous) {
    board.controls = board.solved ? empty : finish.available?.(board, previous) ?? finish.controls;
    board.target = board.solved ? null : finish.next(board);
    return freeze(board);
  }

  // A station keeps this closure for the round; a board is a read-only snapshot of the visible puzzle.
  function prepare(kind, seed) {
    if (!Object.hasOwn(puzzles, kind)) throw new RangeError(`Unknown classroom chore: ${kind}`);
    const puzzle = puzzles[kind];
    const finish = finishes[kind];
    let state = Math.imul(seed, 0x9e3779b9) >>> 0;
    function pick(count) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state * count) / 0x100000000);
    }
    let board = freeze({
      kind, controls: puzzle.controls, finishing: false, solved: false, note: "", cue: null, ...puzzle.start(pick),
    });
    return {
      view: () => board,
      press(control) {
        if (board.solved) return "This preparation is complete.";
        const phase = board.finishing ? finish : puzzle;
        const slot = phase.controls.indexOf(control);
        if (slot === -1 || (board.controls !== phase.controls && !board.controls.includes(control))) {
          return "That control is not on this board.";
        }
        const change = phase.press(board, slot);
        if (board.finishing) {
          board = finishView(finish, { ...board, cue: null, ...change }, board);
        } else if (change.solved) {
          board = finishView(finish, {
            kind, finishing: true, solved: false, prompt: finish.prompt, note: change.note,
            cue: change.cue ?? null, ...finish.start(pick, board),
          });
        } else {
          board = freeze({ ...board, cue: null, ...change });
        }
        return "";
      },
      next: () => board.finishing ? board.target : puzzle.next(board),
    };
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function art(className, color, mark) {
    const node = element("span", className, mark);
    node.setAttribute("aria-hidden", "true");
    if (color) node.style.setProperty("--dye", color);
    return node;
  }

  function drawPaint(ui) {
    const card = element("div", "chore-mix-card");
    const chip = art("chore-sample", "", "✦");
    const recipeText = element("div", "chore-recipe");
    const name = element("strong");
    const drops = element("div", "chore-recipe-drops");
    recipeText.append(name, drops);
    card.append(chip, recipeText);
    const tray = element("div", "chore-row chore-palette");
    const wells = pigmentIds.map((id, slot) => {
      const pigment = pigments[id];
      const control = ui.button(slot, "chore-pigment");
      control.append(art("chore-paint-well", pigment.color, pigment.mark), element("span", "", pigment.name));
      tray.append(control);
      return control;
    });
    const mix = ui.button(pigmentIds.length, "chore-mix");
    mix.textContent = "Mix paint";
    ui.layout("Pick the two pigments on the card, then mix.", card, tray, mix);
    return (board, previous) => {
      if (board.recipe !== previous?.recipe) {
        chip.style.setProperty("--dye", board.recipeColor);
        name.textContent = board.recipeName;
        drops.replaceChildren(...board.recipe.map((id) => {
          const pigment = pigments[id];
          const drop = element("span", "chore-ingredient");
          drop.dataset.color = id;
          drop.append(art("chore-dot", pigment.color, pigment.mark), pigment.name);
          return drop;
        }));
      }
      if (board.selected !== previous?.selected) {
        wells.forEach((control, slot) => control.setAttribute("aria-pressed", String(board.selected.includes(pigmentIds[slot]))));
      }
    };
  }

  function drawScience(ui) {
    const rack = element("div", "chore-row chore-flask-rack");
    const flasks = flaskColors.map((color, slot) => {
      const flask = art("chore-flask", color);
      const fill = art("chore-liquid");
      flask.append(fill, art("chore-fill-line"), art("chore-glass-shine"));
      const readout = element("span", "chore-readout");
      const control = ui.button(slot, "chore-flask-control");
      control.append(flask, readout);
      rack.append(control);
      return { control, flask, fill, readout };
    });
    ui.layout("Tap to fill each flask to its line. Tap a full flask to empty it.", rack);
    return (board, previous) => {
      flasks.forEach(({ control, flask, fill, readout }, slot) => {
        const target = board.targets[slot], level = board.levels[slot];
        if (target !== previous?.targets[slot]) {
          flask.style.setProperty("--target", target);
          control.dataset.target = String(target);
        } else if (level === previous.levels[slot]) return;
        fill.style.setProperty("--level", level);
        readout.textContent = `${level} / ${target}`;
        control.classList.toggle("chore-checked", level === target);
        control.setAttribute(
          "aria-label",
          `Flask ${slot + 1}, ${level} of ${target} drops${level === 3 ? "; tap to empty" : "; tap to add a drop"}`,
        );
      });
    };
  }

  function drawPlants(ui) {
    const bench = element("div", "chore-row chore-potting-bench");
    const pots = ui.controls.map((_, slot) => {
      const soil = element("span", "chore-soil");
      const pot = art("chore-pot");
      pot.innerHTML = sproutArt;
      pot.append(art("chore-water-drop", "", "✦"));
      const control = ui.button(slot, "chore-pot-control");
      control.append(pot, soil);
      bench.append(control);
      return { control, soil };
    });
    const labels = { dry: "Dry", damp: "Damp", watered: "Watered" };
    ui.layout("Water the two wilted sprouts. Leave the damp pots alone.", bench);
    return (board, previous) => {
      pots.forEach(({ control, soil }, slot) => {
        const state = board.pots[slot];
        if (state === previous?.pots[slot]) return;
        const watered = state === "watered";
        control.dataset.dry = String(state === "dry");
        control.classList.toggle("chore-watered", watered);
        control.classList.toggle("chore-checked", watered);
        soil.textContent = labels[state];
        control.setAttribute("aria-label", `Pot ${slot + 1}: ${state}`);
      });
    };
  }

  function drawBooks(ui) {
    const shelf = element("div", "chore-row chore-bookshelf");
    const slots = ui.controls.map((_, slot) => {
      const spine = art("chore-book-spine");
      spine.append(art("chore-book-label"));
      const tag = element("span", "chore-size-tag");
      const control = ui.button(slot, "chore-book");
      control.append(spine, tag);
      shelf.append(control);
      return { control, spine, tag };
    });
    ui.layout("Tap any two books to swap them. Put the shortest on the left.", shelf);
    return (board, previous) => {
      slots.forEach(({ control, spine, tag }, slot) => {
        const height = board.order[slot];
        if (height !== previous?.order[slot]) {
          control.dataset.height = String(height);
          control.setAttribute("aria-label", `Slot ${slot + 1}: book size ${height} of 4`);
          spine.style.setProperty("--dye", bookStyles[height - 1]);
          spine.style.setProperty("--size", height);
          tag.textContent = height;
        }
        if (board.selected !== previous?.selected) control.setAttribute("aria-pressed", String(board.selected === slot));
      });
    };
  }

  function drawMusic(ui) {
    const card = element("ol", "chore-pattern");
    card.setAttribute("role", "list");
    card.setAttribute("aria-label", "Chime pattern");
    const rail = element("div", "chore-row chore-chime-rail");
    shapeIds.forEach((id, slot) => {
      const shape = shapes[id];
      const control = ui.button(slot, "chore-chime");
      control.setAttribute("aria-label", shape.name);
      control.append(art("chore-chime-bar", shape.color, shape.mark));
      rail.append(control);
    });
    ui.layout("Tap the matching shapes in the order on the card.", card, rail);
    return (board, previous) => {
      if (board.pattern !== previous?.pattern) {
        card.replaceChildren(...board.pattern.map((id) => {
          const shape = shapes[id];
          const cell = element("li", "chore-pattern-cell");
          cell.dataset.shape = id;
          cell.append(
            art("chore-pattern-mark", shape.color, shape.mark),
            element("span", "chore-visually-hidden", shape.name),
          );
          return cell;
        }));
      } else if (board.step === previous.step) return;
      for (let slot = 0; slot < board.pattern.length; slot++) {
        const cell = card.children[slot];
        cell.classList.toggle("chore-played", slot < board.step);
        if (slot === board.step) cell.setAttribute("aria-current", "step");
        else cell.removeAttribute("aria-current");
      }
    };
  }

  function drawFinishPaint(ui) {
    const poster = element("div", "chore-alignment");
    const ink = art("chore-poster-ink");
    ink.innerHTML = `<svg viewBox="0 0 100 65" focusable="false">
      <path fill="currentColor" d="M3 57 31 24l18 20 20-31 28 44Z"/>
      <path fill="none" stroke="currentColor" stroke-width="3" d="M4 61h92m-83-7 13-15 5 5 8-7m18 7 8-13 5 7 7-7"/>
      <circle fill="none" stroke="currentColor" stroke-width="3" cx="23" cy="15" r="8"/>
    </svg>`;
    poster.append(ink);
    const stamps = corners.map((name) => {
      const stamp = element("div", "chore-registration");
      const mark = art("chore-register-mark");
      const state = element("span", "chore-finish-small");
      stamp.append(mark, element("strong", "", name), state);
      poster.append(stamp);
      return { stamp, mark, state };
    });
    const tray = element("div", "chore-row");
    directions.forEach((direction, slot) => {
      const control = ui.button(slot);
      control.append(art("chore-finish-arrow", "", ["←", "→", "↑", "↓"][slot]), `Nudge ${direction}`);
      tray.append(control);
    });
    ui.layout(ui.prompt, poster, tray);
    return (board, previous) => {
      if (board.recipeColor !== previous?.recipeColor) ink.style.setProperty("--dye", board.recipeColor);
      if (board.offsets === previous?.offsets && board.corner === previous.corner) return;
      stamps.forEach(({ stamp, mark, state }, slot) => {
        const aligned = slot < board.corner;
        mark.dataset.offset = aligned ? "" : board.offsets[slot];
        state.textContent = aligned ? "Aligned ✓" : `${slot === board.corner ? "Next: " : ""}Too far ${board.offsets[slot]}`;
        if (slot === board.corner) stamp.setAttribute("aria-current", "step");
        else stamp.removeAttribute("aria-current");
      });
    };
  }

  function drawFinishScience(ui) {
    const ticket = element("div", "chore-finish-ticket");
    const face = art("chore-tag");
    const caption = element("strong");
    ticket.append(face, caption);
    const rack = element("div", "chore-row chore-flask-rack");
    const receivers = flaskColors.map((color, slot) => {
      const control = ui.button(slot);
      const flask = art("chore-finish-flask", color);
      const name = element("strong");
      const label = element("span", "chore-finish-small");
      control.append(flask, name, label);
      rack.append(control);
      return { control, flask, name, label };
    });
    ui.layout(ui.prompt, ticket, rack);
    return ({ sockets, tags, tagged }, previous) => {
      if (tags === previous?.tags && tagged === previous.tagged) return;
      const loose = tagShapes[tags[tagged]];
      face.textContent = loose?.mark ?? "✓";
      caption.textContent = loose ? `Loose tag: ${loose.name}` : "Every tag is hung";
      receivers.forEach(({ control, flask, name, label }, slot) => {
        const shape = tagShapes[sockets[slot]];
        const done = tags.indexOf(sockets[slot]) < tagged;
        flask.textContent = shape.mark;
        flask.dataset.tagged = String(done);
        name.textContent = `Flask ${slot + 1}: ${shape.name}`;
        label.textContent = done ? "Tagged ✓" : "Etched mark";
        control.classList.toggle("chore-checked", done);
      });
    };
  }

  function drawFinishPlants(ui) {
    const bench = element("div", "chore-row chore-outlet-bench");
    const outlets = ui.controls.slice(0, -1).map((_, slot) => {
      const control = ui.button(slot);
      const wheel = art("chore-valve");
      const setting = element("span", "chore-finish-small");
      const tray = element("span", "chore-finish-small");
      control.append(wheel, element("strong", "", `Turn outlet ${slot + 1}`), setting, tray);
      bench.append(control);
      return { control, wheel, setting, tray };
    });
    const test = ui.button(outlets.length);
    test.textContent = "Test outlets";
    ui.layout(ui.prompt, bench, test);
    return ({ flows, requiredFlows }, previous) => {
      if (flows === previous?.flows) return;
      outlets.forEach(({ control, wheel, setting, tray }, slot) => {
        const value = flows[slot];
        const target = requiredFlows[slot];
        const matched = value === target;
        wheel.style.setProperty("--turn", `${value * 60}deg`);
        setting.textContent = `Set to ${flow[value]}${matched ? " ✓" : ""}`;
        tray.textContent = target === 2 ? "Seedlings need mist" : "Roots need drip";
        control.classList.toggle("chore-checked", matched);
      });
    };
  }

  function drawFinishBooks(ui) {
    const cart = element("div", "chore-row chore-book-cart");
    const shelf = element("div", "chore-row chore-bookshelf chore-library-shelves");
    const books = library.map((_, slot) => {
      const control = ui.button(slot);
      const spine = art("chore-book-spine");
      spine.append(art("chore-book-label"));
      const label = element("span", "chore-finish-small");
      control.append(spine, label);
      cart.append(control);
      return { control, spine, label };
    });
    const shelves = library.map((item, slot) => {
      const control = ui.button(library.length + slot);
      const sign = art("chore-shelf-sign", item.color, ["✿", "▤", "☾"][slot]);
      const itemState = element("span", "chore-finish-small");
      control.append(sign, element("strong", "", item.shelf), itemState);
      shelf.append(control);
      return { control, itemState };
    });
    const cartTitle = element("strong", "", "On the cart");
    const shelfTitle = element("strong", "", "Shelf signs");
    ui.layout(ui.prompt, cartTitle, cart, shelfTitle, shelf);
    return ({ cart, carried }, previous) => {
      if (cart === previous?.cart && carried === previous.carried) return;
      books.forEach(({ control, spine, label }, slot) => {
        const book = library[cart[slot]];
        const holding = carried === slot;
        control.setAttribute("aria-pressed", String(holding));
        spine.hidden = !book;
        if (book) spine.style.setProperty("--dye", book.color);
        label.textContent = book ? `${book.title}${holding ? " · In hand" : ""}` : "Parked ✓";
      });
      shelves.forEach(({ control, itemState }, slot) => {
        const filled = !cart.includes(slot);
        itemState.textContent = filled ? "Filed ✓" : "Open";
        control.classList.toggle("chore-checked", filled);
      });
    };
  }

  function drawFinishMusic(ui) {
    const instrument = element("div", "chore-tuning");
    const dial = art("chore-tuning-scale");
    for (let notch = -3; notch <= 3; notch++) {
      const tick = art("chore-tuning-tick", "", notch === 0 ? "◆" : "|");
      tick.dataset.notch = String(notch);
      dial.append(tick);
    }
    const readout = element("strong");
    instrument.append(dial, readout);
    const row = element("div", "chore-row");
    ["Lower striker", "Raise striker", "Test striker"].forEach((name, slot) => {
      const control = ui.button(slot);
      control.append(art("chore-finish-arrow", "", ["↓", "↑", "✦"][slot]), name);
      row.append(control);
    });
    ui.layout(ui.prompt, instrument, row);
    return ({ pitch }, previous) => {
      if (pitch === previous?.pitch) return;
      if (previous) delete dial.children[previous.pitch + 3].dataset.needle;
      dial.children[pitch + 3].dataset.needle = "true";
      readout.textContent = tuning(pitch);
    };
  }

  const mounted = new WeakMap();
  const lastFocus = new WeakMap();

  function mount(host, board, onPress) {
    let instance = mounted.get(host);
    if (instance && instance.board.kind !== board.kind) {
      instance.cleanup();
      instance = undefined;
    }
    if (!instance) {
      const root = element("div", "chore-game");
      root.dataset.chore = board.kind;
      const status = element("div", "chore-response");
      status.setAttribute("role", "status");
      function activate(event) {
        const button = event.target.closest("[data-chore-control]");
        const control = button?.dataset.choreControl;
        if (root.contains(button) && instance.board.controls.includes(control)) instance.onPress(control);
      }
      instance = { root, status, activate, board: null, onPress, cleanup: null };
      root.addEventListener("click", activate);
      mounted.set(host, instance);
      host.append(root);
    }
    const { root, status, board: previous } = instance;
    const phaseChanged = board.finishing !== previous?.finishing;
    let phaseFocus;
    if (phaseChanged) {
      const phase = (board.finishing ? finishes : puzzles)[board.kind];
      const buttons = [];
      const hadFocus = root.contains(host.ownerDocument.activeElement);
      if (board.finishing) root.dataset.finishing = "true";
      else delete root.dataset.finishing;
      instance.buttons = buttons;
      instance.draw = phase.draw({
        controls: phase.controls,
        prompt: board.prompt,
        button(slot, className = "") {
          const button = element("button", className ? `chore-control ${className}` : "chore-control");
          button.type = "button";
          button.dataset.choreControl = phase.controls[slot];
          buttons.push(button);
          return button;
        },
        layout(text, ...pieces) {
          const instructions = element("p", "chore-instructions", text);
          if (board.finishing) {
            instructions.tabIndex = -1;
            const heading = element("h4", "chore-finish-heading", "Finishing work");
            root.replaceChildren(heading, instructions, ...pieces, status);
          } else {
            root.replaceChildren(instructions, ...pieces, status);
          }
          if (hadFocus) phaseFocus = instructions;
        },
      });
    }
    const { buttons, draw } = instance;
    if (board !== previous) {
      draw(board, phaseChanged ? undefined : previous);
      if (board.note !== previous?.note) status.textContent = board.note;
      if (board.solved !== previous?.solved) {
        if (board.solved) root.dataset.complete = "true";
        else delete root.dataset.complete;
      }
      if (board.controls !== previous?.controls) {
        for (const button of buttons) {
          if (board.controls.includes(button.dataset.choreControl)) button.removeAttribute("aria-disabled");
          else button.setAttribute("aria-disabled", "true");
        }
      }
      instance.board = board;
    }
    instance.onPress = onPress;
    phaseFocus?.focus({ preventScroll: true });
    const focus = lastFocus.get(host);
    if (focus) {
      lastFocus.delete(host);
      const doc = host.ownerDocument;
      if (doc.activeElement === doc.body) {
        buttons.find((button) => button.dataset.choreControl === focus)?.focus({ preventScroll: true });
      }
    }
    // Same-host updates keep the live region, art transitions, and focused button in place.
    function cleanup() {
      if (instance.cleanup !== cleanup) return;
      const focused = host.ownerDocument.activeElement;
      if (root.contains(focused) && focused.dataset.choreControl) lastFocus.set(host, focused.dataset.choreControl);
      mounted.delete(host);
      root.removeEventListener("click", instance.activate);
      root.remove();
      instance.cleanup = null;
    }
    instance.cleanup = cleanup;
    return cleanup;
  }

  return { prepare, mount };
})();
