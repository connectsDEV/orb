import { fork } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

const groups = new Map([
  ['author', 'Author tools'], ['release', 'Build and rollback'], ['wallet', 'Confidential wallet'],
  ['treasury', 'Sponsor treasury'], ['services', 'Metering and markets'], ['policy', 'Deposits, approval and fleet'],
]);
const root = resolve(import.meta.dirname, '..');
const nativeGroups = new Set(['services', 'policy']);
const inputs = ['POLICY_TEST_WASM', 'FLEET_TEST_WASM', 'BADGE_V1_TEST_WASM', 'BADGE_V2_TEST_WASM',
  'VERDICT_TEST_WASM', 'METERING_HOST', 'MARKET_TEST_WASM', 'MARKET_ACCEPTANCE_HOST', 'QUALIFIED_MARKET_HOST'];

async function loadBuild() {
  process.env.CARGO_TARGET_DIR ??= resolve(root, 'artifacts/entry-target');
  const paths = JSON.parse(await readFile(resolve(root, 'artifacts/entry-inputs.json'), 'utf8'));
  for (const suffix of inputs) {
    const name = `BAGLE_${suffix}`;
    if (!isAbsolute(paths[name])) throw new Error(`Expected an absolute ${name} path`);
    process.env[name] = paths[name];
  }
}

function exercise(id) {
  return new Promise((accept, reject) => {
    const child = fork(import.meta.filename, [id], { cwd: root, execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    let rows;
    child.once('message', value => { rows = value; });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0 && rows?.length) accept(rows);
      else reject(new Error(`Local check failed: ${id}`));
    });
  });
}

export async function checkAll(report, native = true) {
  let passed = true;
  for (const [id, title] of groups) {
    if (!native && nativeGroups.has(id)) {
      report({ title, state: 'Needs --proofs' });
      passed = false;
      continue;
    }
    report({ title, state: 'Running' });
    try {
      const rows = await exercise(id);
      report({ title, state: 'Checked locally', rows });
    } catch (error) {
      console.error(error.message);
      report({ title, state: 'Failed · see terminal' });
      passed = false;
    }
  }
  return passed;
}

if (import.meta.main) {
  const id = process.argv[2];
  if (process.send && groups.has(id)) {
    if (nativeGroups.has(id)) await loadBuild();
    const { run } = await import(`./${id}.mjs`);
    const rows = await run();
    process.send(rows.map(({ title, outcome, refusal, limitation }) => {
      if (![title, outcome, refusal, limitation].every(value => typeof value === 'string' && value.trim())) {
        throw new Error('Incomplete exercise result');
      }
      return { title, outcome, refusal, limitation };
    }));
    process.disconnect();
  } else {
    if (id) throw new Error('Usage: node entry/check.mjs');
    if (!await checkAll(report => console.log(JSON.stringify(report)))) process.exitCode = 1;
  }
}
