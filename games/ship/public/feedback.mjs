// Brief original interface sounds. No microphone, audio files or remote dependencies.
let context;
const button = document.getElementById('audio');
let enabled = false;
function pulse(from, to, duration, volume, type = 'sine', delay = 0) {
  if (!enabled || context.state !== 'running') return;
  const start = context.currentTime + delay;
  const osc = context.createOscillator(),
    gain = context.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, start);
  osc.frequency.exponentialRampToValueAtTime(to, start + duration);
  gain.gain.setValueAtTime(0, start);
  gain.gain.linearRampToValueAtTime(volume, start + 0.008);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  osc.connect(gain).connect(context.destination);
  osc.start(start);
  osc.stop(start + duration);
}
export function cue(kind) {
  switch (kind) {
    case 'task':
      pulse(480, 1060, 0.19, 0.115);
      pulse(880, 1150, 0.25, 0.085, 'sine', 0.09);
      break;
    case 'discuss':
      pulse(270, 710, 0.4, 0.085, 'triangle');
      pulse(710, 350, 0.5, 0.08, 'triangle', 0.29);
      break;
    case 'vote':
      pulse(440, 660, 0.22, 0.08);
      break;
    case 'intro':
      pulse(70, 240, 0.68, 0.12, 'triangle');
      break;
    case 'eject':
      pulse(420, 55, 0.9, 0.14, 'triangle');
      break;
    case 'over':
      pulse(200, 530, 0.85, 0.115);
      pulse(680, 480, 0.7, 0.055, 'sine', 0.18);
      break;
    case 'dead':
      pulse(125, 36, 0.38, 0.18, 'sawtooth');
      break;
    case 'step':
      pulse(85, 35, 0.075, 0.035, 'triangle');
      break;
    case 'click':
      pulse(600, 370, 0.054, 0.054);
      break;
  }
}
if (!window.AudioContext) button.hidden = true;
button.addEventListener('click', async () => {
  context ??= new AudioContext();
  enabled = !enabled;
  button.textContent = enabled ? 'Sound on' : 'Sound off';
  button.setAttribute('aria-pressed', String(enabled));
  if (enabled) {
    await context.resume();
    cue('click');
  } else await context.suspend();
});
document.addEventListener('click', (event) => {
  if (event.target.closest('button:not(#audio)')) cue('click');
});
