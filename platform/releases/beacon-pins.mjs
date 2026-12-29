// SHA-256 of reviewed UTF-8/LF sources. These values are not learned from candidate input.
export const beaconPins = Object.freeze(Object.fromEntries([
  ['beacon.capnp.in', './beacon.capnp.in', 'd2224d21ef741a0a4ccd91b88af818ba8decaffb93182b337c833804482cc869'],
  ['beacon-entry.mjs', './beacon-entry.mjs', 'd7d22c515a63b6216e3bcbe2ae5e5452d05e0ed6394ee3dd0702947e803b9a95'],
  ['beacon-dispatch.mjs', './beacon-dispatch.mjs', 'a684d2281ea2382afbe08cd04521799090afc32252e7d50b23aca7747d9e184a'],
  ['beacon-denied.mjs', './beacon-denied.mjs', '3a34edc0aee4410ea74798ceb030219b6c1e729443e754541c8cc6e2dc79dcb3'],
  ['beacon-v1.mjs', './beacon-v1.mjs', '08bf45a6b30c1e2d5154075d46065e46a298f991f25783d334b69f4979d8310f'],
  ['beacon-v2.mjs', './beacon-v2.mjs', 'ba088ac15603877a9e3789eab940417fffa271ef2fa947129c6cc22f503fe875'],
  ['beacon-preview.html', './beacon-preview.html', '20974111c1c7f4cd53e5559bf280d4f2a745f7d198fcd7e6044abc6eb3b923ee'],
  ['beacon-game.mjs', '../room/beacon/game.mjs', '664850103ac0da96bd36e5417ff49fd079505b8c696c5ce7bb0dd99e812ec2fe'],
  ['room-protocol.mjs', '../room/protocol.mjs', '55412ba90a0db6a8a5e112d18317e650025f47889be246ed31531d9300816eaf'],
].map(([name, path, digest]) => [name, Object.freeze({ path, digest })])));
