Workshop.register("books", {
  help: "Latch the cart in its bay",
  prank: "Tilt the cart across the aisle",
  warning: "Cart poised to tip",
  prevent: "Steady the cart",
  damage: "Aisle blocked by a book cart",
  repair: "Park the cart in its bay",
  instructions: "The books are sorted. Latch the cart in the marked bay to keep the short aisle clear.",
  tell: "The cart is tipping toward the short aisle. Steady it before it blocks the way.",
  effect: "The short aisle is blocked. Take the long way around the reading table, or park the cart in its marked bay. The books are still sorted.",
  attempt: "tip the cart at",
  handled: "worked on the cart",
  footprint: Object.freeze({ x: 260, y: 947, w: 122, h: 64 }),
  bay: Object.freeze({ x: 53, y: 949, w: 66, h: 46 }),
  policy: Object.freeze({ risk: 0.76, report: 0.24, counter: 0.94 }),
  picture({ stage, choice, progress }) {
    const tilt = stage === "active" ? 1 : stage === "tell" ? 0.4 + progress * 0.6
      : stage === "repair" ? 1 - progress : stage === "prevent" ? 0.65 * (1 - progress)
      : stage === "handling" && choice === "prank" ? progress * 0.4 : 0;
    const latched = stage === "ready" || (stage === "handling" && choice === "help" && progress >= 0.7);
    const label = latched ? "Sorted book cart latched in its bay" : stage === "active"
      ? "Tipped book cart across the short aisle; bay empty" : stage === "repair"
      ? "Moving the sorted book cart back toward its bay" : stage === "prevent"
      ? "Steadying the sorting cart before it tips" : tilt
      ? "Sorted book cart tipping out of its bay" : "Sorted book cart in its marked bay";
    return `<svg viewBox="0 0 200 96" role="img" aria-label="${label}">
      <rect x="2" y="2" width="196" height="92" rx="11" fill="#f9e2b0" stroke="#7e5437" stroke-width="2"/>
      <path d="M82 13v70M124 13v70" stroke="#a16a43" stroke-width="2" stroke-dasharray="5 5"/>
      <rect x="14" y="20" width="66" height="61" rx="5" fill="none" stroke="#553f38" stroke-width="2" stroke-dasharray="5 3"/>
      <path d="M150 56h37v24h-37z" fill="#c08350" stroke="#644539" stroke-width="3"/>
      <path d="M155 80v7m27-7v7" stroke="#644539" stroke-width="4"/>
      <g transform="translate(${Math.round(tilt * 46)} 0) rotate(${Math.round(tilt * 30)} 73 73)">
        <path d="M20 49h48v19H25V44h-8" fill="#cf8a56" stroke="#4a4051" stroke-width="3" stroke-linejoin="round"/>
        <rect x="28" y="39" width="8" height="11" rx="1" fill="#437875" stroke="#4a4051" stroke-width="2"/>
        <rect x="37" y="35" width="8" height="15" rx="1" fill="#d2963d" stroke="#4a4051" stroke-width="2"/>
        <rect x="46" y="30" width="8" height="20" rx="1" fill="#a75d5d" stroke="#4a4051" stroke-width="2"/>
        <rect x="55" y="24" width="8" height="26" rx="1" fill="#7b688d" stroke="#4a4051" stroke-width="2"/>
        <circle cx="30" cy="72" r="5" fill="#4a4051"/><circle cx="62" cy="72" r="5" fill="#4a4051"/>
      </g>
      ${latched ? '<path d="m66 57 4 5 9-11" fill="none" stroke="#35584d" stroke-width="4" stroke-linecap="round"/>' : ""}
    </svg>`;
  },
});
