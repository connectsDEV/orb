import { listenPlayerPairing } from '../../kit/player/index.mjs';
import { launchPolicy } from '../player-demo/policy.mjs';

export const controls = Object.freeze({ listenPlayerPairing, launchPolicy,
  async openSynthetic(options) {
    const { openSynthetic } = await import('./synthetic.mjs');
    return openSynthetic(options);
  },
});
