globalThis.Notebook = (() => {
  "use strict";
  const headings = {
    firsthand: "What I saw",
    reported: "What I heard",
    inferred: "Possibilities, not proof",
    meeting: "Meeting record",
  };

  function pages({ clues }) {
    if (!clues.length)
      return '<p class="hint">Nothing written yet. Stay near a project to see who handles it.</p>';

    const groups = Object.groupBy(clues, (clue) => clue.section);

    function entry({ text, origin, time, seenAt, source, section }) {
      const at = Campus.clock(time);
      const details = [at];
      if (section === "reported" && source != null) details.push(`Source: ${Campus.seats[source].name}`);
      if (origin != null) details.push(origin);
      if (seenAt != null && Campus.clock(seenAt) !== at) details.push(`Seen ${Campus.clock(seenAt)}`);
      return `<li><small>${details.join(" · ")}</small>${text}</li>`;
    }

    let html = '<div class="notebook">';
    if (groups.reported)
      html += '<p class="hint">The same slip means the same source, even when someone else repeats it.</p>';
    for (const [section, title] of Object.entries(headings)) {
      const group = groups[section];
      if (!group) continue;
      html += `<section data-notes="${section}"><h3>${title}</h3><ol class="chorus">`;
      for (let i = group.length - 1; i >= 0; i--) html += entry(group[i]);
      html += "</ol></section>";
    }
    return html + "</div>";
  }
  return { pages };
})();
