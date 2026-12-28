// Original, procedural one-shot desk sounds. No recording, music or samples.
globalThis.Foley = (() => {
  let engine, gain, noise;
  let enabled = false;
  const active = new Map();

  function stop(kind) {
    const voices = active.get(kind);
    if (voices) for (const dispose of voices) dispose(true);
  }

  function clear() {
    for (const kind of active.keys()) stop(kind);
  }

  function resume() {
    // A blocked resume can remain pending. Never queue gameplay cues behind it.
    if (enabled && !document.hidden && engine.state !== "running")
      void engine.resume().catch(() => {});
  }

  function on(value) {
    if (!value) {
      enabled = false;
      if (gain) gain.gain.value = 0;
      clear();
      return false;
    }
    if (!engine) {
      if (!window.AudioContext) return false;
      let context;
      try {
        context = new window.AudioContext();
        gain = context.createGain();
        gain.connect(context.destination);
        noise = context.createBuffer(1, Math.floor(context.sampleRate * 0.31), context.sampleRate);
        const samples = noise.getChannelData(0);
        for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
      } catch {
        if (context) void context.close().catch(() => {});
        return false;
      }
      engine = context;

      engine.addEventListener("statechange", () => {
        if (engine.state !== "running") clear();
      });
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) clear();
      });
      window.addEventListener("pagehide", clear);
    }
    enabled = true;
    gain.gain.value = 0.38;
    resume();
    return true;
  }

  function cue(kind) {
    if (!enabled || engine.state !== "running" || document.hidden) return;
    stop(kind);
    const voices = new Set();
    const t = engine.currentTime;

    function hit(src, start, volume, duration, through = src) {
      const env = engine.createGain();
      env.gain.setValueAtTime(0.0001, start);
      env.gain.exponentialRampToValueAtTime(volume, start + 0.004);
      env.gain.exponentialRampToValueAtTime(0.0001, start + duration);
      through.connect(env).connect(gain);
      function dispose(stop) {
        voices.delete(dispose);
        if (!voices.size) active.delete(kind);
        src.onended = null;
        env.disconnect();
        through.disconnect();
        if (src !== through) src.disconnect();
        if (stop) src.stop();
      }
      voices.add(dispose);
      src.onended = () => dispose(false);
      src.start(start);
      src.stop(start + duration + 0.008);
    }
    function knock(freq, vol, length, offset = 0, sweep = 1) {
      const osc = engine.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, t + offset);
      osc.frequency.exponentialRampToValueAtTime(freq * sweep, t + offset + length);
      hit(osc, t + offset, vol, length);
    }
    function brush(from, to, vol, length, offset = 0) {
      const src = engine.createBufferSource();
      src.buffer = noise;
      const filter = engine.createBiquadFilter();
      filter.type = "bandpass";
      filter.Q.value = 1.4;
      filter.frequency.setValueAtTime(from, t + offset);
      filter.frequency.exponentialRampToValueAtTime(to, t + offset + length);
      src.connect(filter);
      hit(src, t + offset, vol, length, filter);
    }
    switch (kind) {
      case "bell":
        for (const delay of [0, 0.115]) {
          knock(747, 0.17, 0.63, delay);
          knock(1117, 0.12, 0.45, delay);
          knock(1971, 0.062, 0.23, delay);
          knock(3340, 0.028, 0.19, delay);
          brush(3200, 1000, 0.13, 0.053, delay);
        }
        break;
      case "select": // Pencil on a hard desk
        knock(685, 0.20, 0.066, 0, 0.52);
        brush(1900, 940, 0.13, 0.040);
        break;
      case "work": // Rubber stamp against the desk
        knock(145, 0.61, 0.21, 0, 0.34);
        knock(318, 0.2, 0.082, 0.016, 0.57);
        brush(1340, 230, 0.6, 0.126);
        break;
      case "repair": // Short scrape; fastener seats with a clack
        brush(800, 2700, 0.23, 0.114);
        knock(284, 0.30, 0.097, 0.096, 0.44);
        knock(975, 0.13, 0.062, 0.096, 0.71);
        brush(2500, 680, 0.22, 0.073, 0.096);
        break;
      case "notebook": // Turn the page, then a pencil stroke
        brush(1080, 5900, 0.27, 0.19);
        brush(5100, 3040, 0.22, 0.084, 0.151);
        brush(3160, 4980, 0.16, 0.091, 0.217);
        break;
      case "call": // Two distinct knocks on a classroom door
        knock(223, 0.29, 0.14, 0, 0.45);
        brush(1200, 390, 0.26, 0.09);
        knock(182, 0.43, 0.15, 0.15, 0.44);
        brush(1020, 320, 0.31, 0.105, 0.15);
        break;
      case "lock": // Ballot box catch, then ballots fanned onto the desk
        brush(3820, 1890, 0.20, 0.048);
        knock(372, 0.30, 0.083, 0.043, 0.41);
        brush(2310, 560, 0.33, 0.056, 0.043);
        brush(2000, 4430, 0.18, 0.088, 0.15);
        brush(2750, 4950, 0.21, 0.088, 0.15 + 0.077);
        brush(3610, 1670, 0.27, 0.144, 0.15 + 0.148);
        knock(260, 0.15, 0.083, 0.15 + 0.179, 0.50);
        break;
      case "return": // Chair feet slide out from under a desk
        brush(410, 1430, 0.25, 0.29);
        knock(127, 0.21, 0.18, 0.047, 1.59);
        brush(1320, 320, 0.18, 0.128, 0.17);
        break;
      case "end": // Heavy book shuts
        knock(101, 0.49, 0.27, 0, 0.42);
        brush(740, 195, 0.52, 0.17);
        brush(410, 2700, 0.16, 0.23, 0.061);
        break;
      case "practice": // One local, bright chime bar
        knock(1437, 0.19, 0.31);
        knock(2471, 0.089, 0.14);
        knock(3923, 0.041, 0.071);
        brush(6300, 2620, 0.11, 0.057);
        break;
      case "false": // A tinny rehearsal signal, not the school bell
        for (const delay of [0, 0.074, 0.15]) {
          brush(2120, 3130, 0.34, 0.065, delay);
          knock(549, 0.19, 0.067, delay, 1.29);
          knock(928, 0.11, 0.06, delay, 0.87);
        }
        break;
      case "lights": // A breaker lever snaps into its latch.
        brush(2650, 870, 0.26, 0.044);
        knock(174, 0.31, 0.082, 0.007, 0.46);
        brush(1460, 570, 0.18, 0.046, 0.049);
        break;
      case "alarm": // One gentle electronic two-tone warning, not a bell or siren.
        knock(413, 0.19, 0.19);
        knock(587, 0.17, 0.25, 0.21);
        break;
      case "tell": // A fastener lifts; not confirmed damage
        brush(2200, 3450, 0.16, 0.088);
        knock(602, 0.14, 0.055, 0.048, 0.66);
        break;
      case "ink": // A wet roller drags across paper
        brush(1840, 300, 0.30, 0.23);
        brush(820, 1600, 0.14, 0.13, 0.066);
        break;
      case "tags": // Two loose tags settle against the display rack
        knock(960, 0.17, 0.061, 0, 0.64);
        brush(4200, 1800, 0.14, 0.085);
        knock(712, 0.23, 0.087, 0.083, 0.63);
        break;
      case "divert": // A short trickle and a catch-cup plop
        brush(4600, 1070, 0.21, 0.18);
        knock(318, 0.27, 0.12, 0.11, 0.54);
        break;
      case "cart": // Small wheels roll, then bump to a stop
        brush(480, 1400, 0.23, 0.24);
        knock(155, 0.32, 0.13, 0.164, 0.59);
        brush(1420, 750, 0.18, 0.081, 0.164);
        break;
      case "paper":
        brush(900, 6700, 0.29, 0.24);
        brush(4900, 1440, 0.19, 0.195, 0.065);
        knock(300, 0.095, 0.054, 0.041, 0.59);
        break;
      case "scribble":
        brush(5800, 3150, 0.21, 0.071);
        brush(3300, 5700, 0.15, 0.092, 0.058);
        break;
      case "drop":
        knock(842, 0.25, 0.091, 0, 0.40);
        brush(1440, 440, 0.13, 0.075);
        break;
      case "drain":
        brush(750, 450, 0.20, 0.187);
        knock(522, 0.16, 0.082, 0.029, 0.51);
        knock(411, 0.12, 0.075, 0.084, 0.48);
        break;
      case "water":
        brush(4210, 1750, 0.22, 0.24);
        brush(2930, 1090, 0.18, 0.171, 0.064);
        break;
      case "tick":
        knock(454, 0.19, 0.058, 0, 0.48);
        knock(1206, 0.056, 0.052);
        brush(3750, 360, 0.092, 0.053);
        break;
      default:
        return;
    }
    active.set(kind, voices);
  }
  return { on, resume, cue, stop, clear };
})();
