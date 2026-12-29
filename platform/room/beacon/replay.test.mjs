import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { replayBeacon } from './replay.mjs';

const fixturePath = process.env.BEACON_PIN ?? new URL('../../../docs/beacon-v2.json', import.meta.url);

test('packaged Beacon matches the pinned transcript and its independent variants without off-seat deliveries', async () => {
  const pin = JSON.parse(await readFile(fixturePath, 'utf8'));
  const report = await replayBeacon(pin);
  assert.deepEqual(report.deliveries, {
    main: {
      Ada: { rpc: 1, outcomes: 1 }, Bo: { rpc: 1, outcomes: 1 },
      Cy: { rpc: 4, outcomes: 4 }, Dee: { rpc: 0, outcomes: 0 },
    },
    reverse: {
      Ada: { rpc: 1, outcomes: 1 }, Bo: { rpc: 1, outcomes: 1 },
      Cy: { rpc: 0, outcomes: 0 }, Dee: { rpc: 0, outcomes: 0 },
    },
  });
});
