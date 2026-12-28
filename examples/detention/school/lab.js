(() => {
  "use strict";

  const slots = [86, 180, 274];
  const symbols = [
    "M0,-8a8,8 0 1,0 0,16a8,8 0 1,0 0,-16z",
    "M0,-9 9,7h-18z",
    "M-7,-7H7V7H-7z",
  ];
  const bottles = slots.map((x, slot) => `<g transform="translate(${x} 0)">
    <path d="M-11 25h22v17l12 13q4 3 4 10v31q0 8-8 8h-38q-8 0-8-8V65q0-7 4-10l12-13z"
          fill="#dceee7" stroke="#243b39" stroke-width="3"/>
    <path d="M-20 66q0-5 5-8M-20 68v23m34-31h7m-7 10h7m-7 10h7m-7 10h7"
          fill="none" stroke="#547774" stroke-width="2" stroke-linecap="round"/>
    <rect x="-14" y="19" width="28" height="13" rx="3" fill="#567773" stroke="#243b39" stroke-width="3"/>
    <path d="M-8 23v5m8-5v5m8-5v5" fill="none" stroke="#f4ebd4" stroke-width="2"/>
    <path d="M0 100v35" fill="none" stroke="#46635d" stroke-width="1.5" stroke-dasharray="2 3"/>
    <path d="${symbols[slot]}" transform="translate(0 145)" fill="none" stroke="#294542" stroke-width="2.5"/>
  </g>`).join("");

  function tag(symbol, x, y, tilt) {
    return `<g transform="translate(${x} ${y}) rotate(${tilt})">
      <path d="M-23-13h33l13 13-13 13h-33z" fill="#fff0cc" stroke="#413736" stroke-width="2"/>
      <circle cx="15" cy="0" r="2.5" fill="none" stroke="#413736" stroke-width="1.5"/>
      <path d="${symbols[symbol]}" transform="translate(-5 0)" fill="none" stroke="#413736" stroke-width="2.5"/>
    </g>`;
  }

  function picture({ stage, progress = 0 }) {
    let slide = 0, lift = 0, detail;
    switch (stage) {
      case "handling":
        lift = Math.sin(Math.PI * progress) * 12;
        detail = "The two outside display tags lift for the final check.";
        break;
      case "tell":
        lift = 11;
        detail = "Circle and square tags are loose. The etches still show circle, triangle, square.";
        break;
      case "active":
        slide = 1;
        detail = "Verified mismatch: a square tag over the circle etch and a circle tag over the square etch.";
        break;
      case "prevent":
        lift = 11 * (1 - progress);
        detail = "Reseating loose tags over their matching etched shapes before sign-off.";
        break;
      case "repair":
        slide = 1 - progress;
        lift = Math.sin(Math.PI * progress) * 17;
        detail = "Returning the circle tag to the circle etch and the square tag to the square etch.";
        break;
      case "ready":
        detail = "Signed off: the circle, triangle and square tags match the etched rack.";
        break;
      default:
        detail = "The fills are sealed. Compare the circle, triangle and square tags to the matching etches below.";
    }
    const span = slots[2] - slots[0];
    const tags = tag(0, slots[0] + slide * span, 110 - lift, -Math.round(lift)) +
      tag(1, slots[1], 110, 0) + tag(2, slots[2] - slide * span, 110 + lift, Math.round(lift));
    const indicators = stage === "active"
      ? `<path d="m116 121 8 8m0-8-8 8m180-8 8 8m0-8-8 8" fill="none" stroke="#59383a" stroke-width="3" stroke-linecap="round"/>`
      : "";
    const signoff = stage === "ready"
      ? `<path d="m321 149 6 6 12-13" fill="none" stroke="#294542" stroke-width="3" stroke-linecap="round"/>`
      : "";
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 174" role="img" aria-label="${detail}">
      <title>${detail}</title>
      <rect x="2" y="2" width="356" height="170" rx="18" fill="#edf1df" stroke="#46635d" stroke-width="2"/>
      <path d="M18 131h324v29H18z" fill="#bbd1bc" stroke="#46635d" stroke-width="2"/>
      <path d="M47 96H33v62h14m266-62h14v62h-14" fill="none" stroke="#46635d" stroke-width="2"/>
      ${bottles}${tags}${indicators}${signoff}
      <text x="42" y="145" text-anchor="middle" font-family="sans-serif" font-size="9" fill="#294542">ETCH</text>
    </svg>`;
  }

  Workshop.register("science", {
    help: "Match and sign off",
    prank: "Cross the display tags",
    warning: "Loose display tags",
    prevent: "Reseat the loose tags",
    damage: "Verified label mismatch",
    repair: "Match and reseat the tags",
    instructions: "The fills are sealed and saved. Compare the removable tags with the etched rack shapes below them before signing off.",
    tell: "The circle and square tags are lifting from their slots. Reseat them before the check ends; loose tags aren't a confirmed mismatch.",
    effect: "The square tag sits over the circle etch, and the circle tag sits over the square etch. The fills are intact. Reseat the tags to sign off.",
    handled: "checked the display tags",
    attempt: "try to transpose the display tags at",
    picture,
    policy: Object.freeze({ risk: 0.82, report: 0.62, counter: 0.85 }),
  });
})();
