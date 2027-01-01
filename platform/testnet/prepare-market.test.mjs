import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deployment, expectedSourcePins, materializeMarket, testnet } from './prepare-market.mjs';
import { predictContract } from './stellar.mjs';

const { StrKey } = createRequire(new URL('../../tools/stellar/package.json', import.meta.url))('@stellar/stellar-sdk');
const owner = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const hex = n => n.toString(16).padStart(64, '0');
function review(scope = 1, first = 10) {
  const pairs = ['journal', 'compute', 'qualified'].map((key, i) => {
    const salt = hex(first + i);
    return [key, { salt, contract: predictContract(owner, salt) }];
  });
  const targets = Object.fromEntries(pairs);
  const input = { exercise: 'guarded-markets', operator: 'Shipyard', network: testnet, roles: { owner },
    contract: targets.journal.contract, guardedMarkets: { scope: hex(scope), targets }, resetAnchor: { ledgerHash: hex(99) } };
  input.guardedMarkets.sourceSha256 = expectedSourcePins(input);
  return input;
}

function project(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bagle-market-source-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('fresh market materialization changes only the three reviewed compile-time literals', t => {
  const root = project(t);
  const pinned = review();
  const output = join(root, 'variant');
  const built = materializeMarket(pinned, root, output);
  const source = new URL('../../contracts/market/', import.meta.url);
  const unscope = text => text.replace(/^pub const OFFLINE_(?:NETWORK|SCOPE): .*$/gm, 'only this constant');
  const unjournal = text => text.replace(/^pub const PROJECT_JOURNAL: .*$/m, 'only this constant');
  for (const name of Object.keys(built.sourceSha256)) {
    const original = readFileSync(new URL(name, source), 'utf8');
    const actual = readFileSync(join(output, name), 'utf8');
    if (name === 'src/types.rs') {
      assert.equal(unscope(actual), unscope(original));
      assert.doesNotMatch(actual, /Bagle capacity local fixture v01/);
      assert.match(actual, /const OFFLINE_SCOPE: \[u8; 32\] = \[0, .* 1\];/);
    } else if (name === 'src/project.rs') {
      assert.equal(unjournal(actual), unjournal(original));
      assert(actual.includes(`"${pinned.contract}"`));
    } else assert.equal(actual, original);
  }
  assert.deepEqual(readdirSync(output).sort(), ['Cargo.lock', 'Cargo.toml', 'rust-toolchain.toml', 'src']);
  assert.throws(() => materializeMarket(pinned, root, output), /fresh child/);
});

test('project registry refuses scope and salt reuse across output directories', t => {
  const root = project(t);
  materializeMarket(review(), root, join(root, 'one'));
  assert.throws(() => materializeMarket(review(2, 11), root, join(root, 'overlapping')), /already reserved/);
  assert.throws(() => materializeMarket(review(1, 35), root, join(root, 'same-scope')), /already reserved/);
  assert.doesNotThrow(() => materializeMarket(review(2, 34), root, join(root, 'distinct')));
  assert.deepEqual(readdirSync(root).sort(), ['distinct', 'market-salts.sqlite', 'one']);
});

test('wrong network, crossed journal address, duplicate salts and source drift fail closed', t => {
  const root = project(t);
  const pinned = review();
  assert.throws(() => deployment({ ...pinned, network: 'wrong' }), /wrong network/);
  assert.throws(() => deployment({ ...pinned, contract: pinned.guardedMarkets.targets.qualified.contract }), /wrong project journal/);
  const reused = structuredClone(pinned);
  reused.guardedMarkets.targets.compute = reused.guardedMarkets.targets.journal;
  assert.throws(() => deployment(reused), /reused deployment salt/);
  pinned.guardedMarkets.sourceSha256['Cargo.lock'] = hex(4);
  assert.throws(() => materializeMarket(pinned, root, join(root, 'drift')), /source pins differ/);
  assert.deepEqual(readdirSync(root), []);
});
