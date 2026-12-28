// The press illustrates the same mounted poster in both final choices.
Workshop.register("paint", {
  help: "Roll the poster",
  prank: "Flip the backing ink-side up",
  warning: "Marked backing corner",
  prevent: "Turn the marked corner down",
  damage: "Ink stripe across the poster",
  repair: "Lift and re-press the poster",
  instructions: "The mixed paint is saved. Mount the poster and roll it over the backing.",
  tell: "The marked corner is ink-side up. Turn it down before it touches the poster.",
  effect: "An ink stripe crosses the poster. Lift the sheet and re-press it with the saved paint.",
  handled: "mounted the poster",
  attempt: "flip the backing ink-side up at",
  policy: Object.freeze({ risk: 0.8, report: 0.45, counter: 0.95 }),
  picture({ stage, choice, progress = 0 }) {
    const rollerInUse = stage === "handling" || (stage === "repair" && progress >= 0.35);
    const rePress = stage === "repair" && progress >= 0.35;
    const lift = stage === "repair" && !rePress;
    const flip = stage === "handling" && choice === "prank";
    const inkSide = flip || stage === "tell" || stage === "prevent";
    const turn = stage === "prevent" ? progress : 0;
    const rollerX = stage === "handling" ? 88 + 110 * progress : 88 + 110 * (progress - 0.35) / 0.65;
    const stripeX = rePress ? rollerX + 9 : 94;
    const stripeWidth = 205 - stripeX;
    const backing = stage === "choose" ? "M81 25h129v99H81z" : "M87 28h129v99H87z";
    const label = {
      choose: "Mixed paint beside the poster and its backing, ready to mount",
      handling: flip ? "Mounted poster with the marked backing turned ink-side up" : "Roller pressing the mounted poster onto the clean backing",
      tell: "The marked corner of the backing is raised, ink-side up above the poster",
      active: "An uneven ink stripe runs across the pressed poster",
      prevent: "Turning the raised marked corner down before it touches the poster",
      repair: lift ? "Lifting the striped poster away from the backing" : "Rolling the poster again to clear the ink stripe",
      ready: "The finished poster lies flat with no ink stripe",
    }[stage];
    return `<svg class="workshop-picture" viewBox="0 0 300 146" role="img" aria-label="${label}">
      <g stroke="#352b3b" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round">
        <path d="M28 37h244v93H28z" fill="#c88d73"/>
        <rect x="22" y="29" width="256" height="94" rx="11" fill="#e8b68f"/>
        <path d="M35 49h30m-24 6h22m164 53h38m-28 5h19" stroke="#a36a5f"/>
        <path d="${backing}" fill="#bbaa9b"/>
        <g${lift ? ` transform="rotate(${-18 * Math.min(1, progress / 0.2)} 94 119)"` : ""}>
          <path d="M94 17h111v102H94z" fill="#fff3d6"/>
          <path d="M106 29h87v77h-87z" fill="#f8cc9b"/>
          <circle cx="169" cy="47" r="10" fill="#f9df8a"/>
          <path d="m107 94 25-42 16 26 10-12 34 29v10h-85z" fill="#599091"/>
          <path d="m123 66 9-14 9 15-9-3z" fill="#fff3d6"/>
          ${stage === "active" || lift || (rePress && stripeWidth > 0) ?
            `<path d="M${stripeX} 69H205v13l-${stripeWidth * 0.17}-2-${stripeWidth * 0.25} 3-${stripeWidth * 0.22}-2L${stripeX} 83Z" fill="#492d54" opacity=".87"/>` : ""}
        </g>
        ${inkSide ? `<g>
          <path d="M190 18 216 ${7 + 31 * turn}v${35 - 31 * turn}z" fill="#634b69"/>
          <path d="m205 ${15 + 15 * turn} 6 ${11 - 8 * turn}m0-${13 - 10 * turn}-8 ${12 - 9 * turn}" stroke="#fff3d6" opacity="${1 - turn}"/>
        </g>` : ""}
        <g transform="translate(${rollerInUse ? rollerX : 247} 0)">
          <path d="M0 84v11l14 9v12" fill="none"/>
          <path d="M14 111v16" stroke="#754c56" stroke-width="8"/>
          <rect x="-9" y="35" width="18" height="51" rx="5" fill="#687784"/>
          <path d="M-4 42v36" stroke="#c9d6d3"/>
        </g>
        <ellipse cx="53" cy="103" rx="15" ry="5" fill="#b38270" stroke="none"/>
        <path d="M39 87h28l-4 15H43z" fill="#ecd4af"/>
        <ellipse cx="53" cy="87" rx="14" ry="6" fill="#599091"/>
        <path d="M51 88 64 67" stroke="#754c56" stroke-width="4"/>
      </g>
    </svg>`;
  },
});
