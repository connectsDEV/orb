// The preparation waters the dry sprouts. The final pour fills their tray;
// diverting that dose leaves the pots alone and saves it in the catch cup.
Workshop.register("plants", {
  help: "Pour over the tray",
  prank: "Tilt the flap and pour",
  warning: "Catch flap raised",
  prevent: "Straighten the catch flap",
  damage: "Diverted pour in the catch cup",
  repair: "Return the saved water",
  instructions: "The dry sprouts are watered. Give the whole tray its final pour.",
  tell: "The raised flap points at the catch cup. Straighten it before the pour reaches it.",
  effect: "The catch cup took the tray’s pour. Return that water without rewatering the pots.",
  attempt: "raise the catch flap at",
  handled: "handled the watering can",
  policy: Object.freeze({ risk: 0.82, report: 0.35, counter: 0.88 }),
  picture({ stage, choice, progress = 0 }) {
    const prank = stage === "handling" && choice === "prank";
    const pouring = stage === "handling" && !prank;
    const recover = stage === "repair";
    const active = stage === "active";
    const tilt = prank ? progress : stage === "prevent" ? 1 - progress : Number(stage === "tell" || active || recover);
    const water = active ? 1 : recover ? 1 - progress : 0;
    const gauge = `${Math.round(100 * water)}%`;
    const flap = tilt > 0 ? "flap raised" : "flap straight";
    const pouringBack = recover && progress > 0 && progress < 1;
    const intercepted = active && progress < 0.04;
    const trayWater = stage === "ready" ? 1 : pouring || recover || stage === "prevent" ? progress : 0;
    const waterY = 112 - 26 * water;
    const rippleY = Math.min(waterY + 3, (waterY + 112) / 2);
    const inset = 5 * water;
    const sprouts = [20, 50, 80, 110].map((x) => `<g transform="translate(${x} 88)">
      <path d="M0-8v11m0-4q-10 0-10-7 8 0 10 5m0 1q2-9 11-9-1 7-11 9" fill="#7aa653"/>
      <path d="M-11 2h22l-4 15H-7z" fill="#c37b54"/>
      <path d="M-11 2h22" stroke-width="4"/>
    </g>`).join("");
    return `<svg viewBox="0 0 224 128" role="img" aria-label="Watered sprouts; ${flap}; catch cup ${gauge} full${recover ? ", returning water to the tray" : ""}.">
      <g fill="none" stroke="#26352e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M22 31H15a11 11 0 0 0 0 22h9" stroke-width="4"/>
        <path d="M56 40 84 22l24 4-2 8-19-4-28 25z" fill="#a9aaa0"/>
        <path d="M22 28h35l4 30H20z" fill="#b6ad91"/>
        <path d="M105 26l5 2-2 7-5-2" fill="#e2dbc8"/>
        ${sprouts}
        <path d="M6 104h130l-6 13H12z" fill="#a67b53"/>
        ${trayWater ? `<path d="M14 109h${112 * trayWater}" stroke="#ddfaff" stroke-width="3"/>` : ""}
        <path d="M145 76h62l-8 40h-46z" fill="#e4eade"/>
        ${water > 0 ? `<path d="M${154 - inset} ${waterY}h${44 + 2 * inset}l${-inset} ${112 - waterY}h-44z" fill="#59a0c0" stroke="none"/>
        <path d="M${156 - inset} ${rippleY}h9m4 0h6m5 0h5" stroke="#173f52"/>` : ""}
        <path d="M149 86h10m-8 7h5m-4 6h7m-6 7h4m-2 6h4"/>
        <path d="M143 76 ${143 - 41 * tilt} ${55 - 10 * tilt}" stroke="#84603f" stroke-width="7"/>
        <circle cx="143" cy="76" r="3" fill="#ebbc67"/>
        ${pouring ? '<path d="M105 38q-1 31-13 66" stroke="#397997" stroke-width="3" stroke-dasharray="5 4"/>' : ""}
        ${intercepted ? '<path d="M108 38v11l34 23 14 12" stroke="#397997" stroke-width="3" stroke-dasharray="5 4"/>' : ""}
        ${stage === "tell" ? `<path d="M108 ${39 + 7 * progress}v2" stroke="#397997" stroke-width="3"/>` : ""}
        ${pouringBack ? '<path d="M150 82q-23-6-27 22" stroke="#397997" stroke-width="3" stroke-dasharray="5 4"/>' : ""}
      </g>
      <g fill="#26352e" font-family="sans-serif" font-size="8" font-weight="bold" text-anchor="middle">
        <text x="71" y="126">SPROUT TRAY</text>
        <text x="178" y="126">CATCH CUP · ${gauge}</text>
      </g>
    </svg>`;
  },
});
