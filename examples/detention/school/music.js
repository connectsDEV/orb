// The rehearsal shapes are saved by Workshop before either final choice.
// The striker is a desk mechanism, not a chime or the meeting bell.
(() => {
  'use strict';

  function picture({ stage, choice, progress = 0 }) {
    let angle = -38, lift = 0, felt = 0, ripple = false, latched = false;
    let label = 'Rehearsal shapes saved. Practice dial at its quiet stop.';
    switch (stage) {
      case 'handling':
        angle += (choice === 'prank' ? 92 : 28) * progress;
        lift = (choice === 'prank' ? 11 : 3) * progress;
        label = choice === 'prank' ? 'Turning the practice dial to cock the striker.' : 'Checking the practice dial against its quiet stop.';
        break;
      case 'tell':
        angle = 54;
        lift = 11;
        label = 'The practice dial is past its stop. The striker is cocked, not yet released.';
        break;
      case 'active':
        angle = 75;
        ripple = true;
        label = 'The practice dial is out of position. A ripple marks the local rehearsal signal.';
        break;
      case 'prevent':
        angle = 54 - 92 * progress;
        lift = 11 * (1 - progress);
        felt = progress;
        label = 'Holding the striker while turning the practice dial back to quiet.';
        break;
      case 'repair':
        angle = 75 - 113 * progress;
        felt = progress;
        label = 'Sliding the felt damper under the striker and resetting the practice dial.';
        break;
      case 'ready':
        felt = 1;
        latched = true;
        label = 'Practice dial back at its quiet stop. The striker is secured.';
        break;
    }
    return `<svg viewBox="0 0 300 144" role="img" aria-label="${label}" xmlns="http://www.w3.org/2000/svg">
      <g stroke="#392d45" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
        <path d="M24 44Q24 34 35 32L48 25H219L231 35V112L219 123H35Q24 123 24 113Z" fill="#7e533e"/>
        <rect x="24" y="32" width="196" height="82" rx="10" fill="#e2ae79"/>
        <path d="M35 40H208M35 105H51M188 105H209" fill="none" stroke="#9d6a50" stroke-width="2"/>
        <path d="M29 18H107Q112 18 112 23V43Q112 48 107 48H29Q24 48 24 43V23Q24 18 29 18Z" fill="#fff0c9"/>
        <g stroke-width="2"><circle cx="37" cy="33" r="6" fill="#ad98d9"/><path d="M52 39L59 27L66 39Z" fill="#e99d67"/><rect x="73" y="27" width="12" height="12" rx="1" fill="#87bdb2"/><path d="M91 33L98 26L105 33L98 40Z" fill="#ad98d9"/></g>
        <path d="M57 77A29 29 0 0 1 115 77" fill="none" stroke-width="2"/>
        <path d="M60 56L55 52M85 45V40M110 56L115 52M117 77H124" fill="none" stroke-width="2"/>
        <circle cx="86" cy="79" r="19" fill="#7761a0"/>
        <circle cx="86" cy="77" r="16" fill="#bba6e6"/>
        <path d="M86 77V53" stroke="#fff0c9" stroke-width="5" transform="rotate(${angle} 86 77)"/>
        <circle cx="86" cy="77" r="3" fill="#392d45" stroke="none"/>
        <path d="M127 99H201L204 104H124Z" fill="#7e533e"/>
        <path d="M136 81V98H151V81M135 82L151 85L135 90L151 93L136 97" fill="#efc388" stroke-width="2"/>
        <path d="M145 92L190 ${84 - lift}" fill="none" stroke-width="6"/>
        <rect x="186" y="${77 - lift}" width="15" height="15" rx="5" fill="#edba7c"/>
        <path d="M202 94H212V99H202Z" fill="#fff0c9" stroke-width="2"/>
        <g transform="translate(${(1 - felt) * 27} ${(1 - felt) * 15})" stroke-width="2">
          <path d="M173 92H190L196 98H173Z" fill="#86b9af"/>
          <path d="M176 95H190" stroke="#fff0c9"/>
        </g>
        ${ripple ? '<path d="M223 73Q231 82 223 91M237 64Q251 82 237 100M252 54Q275 82 252 110" fill="none" stroke-width="4"/>' : ''}
        ${latched ? '<path d="M58 103H72M61 99L65 103L72 95" fill="none" stroke-width="3"/>' : ''}
      </g>
    </svg>`;
  }

  Workshop.register('music', {
    help: 'Check the practice dial',
    prank: 'Turn the practice dial past its stop',
    warning: 'Striker cocked past the quiet stop',
    prevent: 'Hold the striker and reset the dial',
    damage: 'Practice dial out of position',
    repair: 'Damp the striker',
    instructions: 'Shapes matched and saved. Check that the practice dial sits at its quiet stop.',
    tell: 'The dial is over its stop. Hold the striker and turn the dial back before it lets go.',
    effect: 'A ripple at the out-of-position dial marks a local rehearsal signal, not a meeting bell. Check the dial and damp the striker, or carry on.',
    attempt: 'turn the practice dial past its stop at',
    handled: 'handled the practice dial',
    cue: 'false',
    picture,
    policy: Object.freeze({ risk: 0.66, report: 0.20, counter: 0.70 }),
  });
})();
