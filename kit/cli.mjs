#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { doctor, init, installSkill } from './author.mjs';
import { inspectProject, planRelease, ProjectError, releaseTargets } from './project.mjs';

const help = `Usage: bagle-kit <command>
  init <new-directory>              Copy the Council starter without overwriting files
  check <game-directory>            Exercise a trusted game.mjs against the local room API
  demo [game-directory]             Serve on http://127.0.0.1:48373/
  doctor                            Report local proof and testnet prerequisites
  verify <receipt.json> --sha256 <digest> [--context <hex>] [--rpc <https-url>]
  install-skill <codex|claude>        Install the skill in this project only
  import <game-directory>            Inspect a trusted project or propose bagle.json without writing it
  preview <game-directory>           Review and manually approve a trusted static build on loopback
  release-plan <game-directory> --target <${releaseTargets.join('|')}>
                                     Compare an unsigned release with a reviewed baseline
  mcp [--project <game-directory>]    Serve read-only author tools over stdio, optionally bound to one trusted project
  player-mcp <loopback-url>           Serve paired player tools over stdio (BAGLE_PLAYER_PAIR_CODE)

For an import proposal, set the scope IDs (tenantId and gameId), list any other required built assets, and explicitly save the reviewed descriptor as bagle.json.
Release planning cannot build, run, preview, sign or deploy; rollback identifies a prior reviewed snapshot, not a deployed build.`;

const hex = /^[0-9a-f]{64}$/;
const projectPath = value => Boolean(value && !value.startsWith('-'));
const settingNames = ['BAGLE_CONTRACT_ID', 'BAGLE_RELEASE_CONFIG', 'BAGLE_MAX_FEE_STROOPS', 'BAGLE_EXPIRES_AT'];

async function printDoctor() {
  const state = await doctor();
  console.log(`Node ${state.node} — ${state.supported ? 'supported' : 'requires Node 26.13.1 or later'}`);
  console.log(`${state.rules} manifest SHA-256: ${state.manifestDigest}`);
  for (const [name, status] of Object.entries(state.parameters)) console.log(`  ${name}: ${status}`);
  console.log(`Local prover: ${state.proverAvailable ? 'found' : 'missing or not executable (build artifacts/verdict-prover)'}`);
  console.log(`Free guest play: ${state.free ? 'available; no wallet required' : 'requires supported Node'}`);
  console.log(`Offline verification: ${state.offlineVerification ? 'available' : 'requires supported Node and the pinned verification key'}`);
  console.log(`Local proof generation: ${state.localProof ? 'available' : 'requires supported Node, matching parameters and the local prover'}`);
  const missing = settingNames.filter(name => !process.env[name]);
  if (missing.length) console.log(`Testnet checkout: disabled; missing ${missing.join(', ')}.`);
  else if (!state.localProof) console.log('Testnet checkout: disabled; local proof prerequisites are missing.');
  else console.log('Testnet checkout: settings present; release, fee cap, expiry and deployment were not validated.');
  console.log(`Testnet RPC: ${process.env.BAGLE_RPC_URL ? 'override present' : 'launcher default'}; not contacted.`);
  console.log('Wallet: testnet only. Requires an authorized host and buyer, and a supported browser wallet or manual Stellar Lab signing. Wallet availability not checked.');
  return state.supported ? 0 : 1;
}

function parseVerify([file, ...flags]) {
  if (!file || file.startsWith('--')) throw new Error('Specify a receipt file.');
  const keys = new Map([['--sha256', 'digest'], ['--context', 'context'], ['--rpc', 'rpc']]);
  const options = {};
  for (let index = 0; index < flags.length; index += 2) {
    const key = keys.get(flags[index]);
    const value = flags[index + 1];
    if (!key || Object.hasOwn(options, key) || !value || value.startsWith('--'))
      throw new Error('Use each of --sha256, --context and --rpc at most once, with a value.');
    options[key] = value;
  }
  if (!hex.test(options.digest ?? '')) throw new Error('Supply an independently pinned SHA-256 digest: 64 lowercase hex digits.');
  if (options.context && !hex.test(options.context)) throw new Error('Expected 64 lowercase hex digits for --context.');
  if (options.rpc) {
    const endpoint = URL.parse(options.rpc);
    if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
      throw new Error('Use a credential-free HTTPS endpoint for --rpc (no userinfo, query or fragment).');
  }
  return { file, options };
}

async function verify({ file, options }) {
  try {
    const bytes = await readFile(file);
    const { verifyReceipt } = await import('./receipt.mjs');
    const result = await verifyReceipt(bytes, options);
    switch (result.status) {
      case 'valid':
        console.log(`Proof valid; ledger inclusion not checked. Context: ${result.context}`);
        return 0;
      case 'corroborated':
        console.log(`corroborated: proof and testnet ledger inclusion checked. Context: ${result.context}`);
        return 0;
      case 'unavailable':
        console.log(`unavailable: proof valid; testnet ledger inclusion could not be corroborated. Context: ${result.context}`);
        return 2;
      default:
        throw new Error('Unexpected verification status.');
    }
  } catch (error) {
    console.error(`conflict: ${error.message}`);
    return 1;
  }
}

export async function main([command, ...args]) {
  if ((!command || ['--help', '-h', 'help'].includes(command)) && args.length === 0) {
    console.log(help);
    return 0;
  }
  try {
    const pathArg = args.length === 1 && args[0] && !args[0].startsWith('--');
    if (command === 'init' && pathArg) console.log(`Council starter: ${await init(args[0])}`);
    else if (command === 'check' && pathArg) {
      const { check } = await import('./cli-check.mjs');
      await check(args[0]);
      console.log('Guest and replacement policy moves accepted; revoked leases, unacknowledged reassignment and duplicate effects rejected.');
    } else if (command === 'demo' && (pathArg || args.length === 0)) {
      const { launch } = await import('./demo.mjs');
      await launch({ directory: args[0] });
    } else if (command === 'doctor' && args.length === 0) return printDoctor();
    else if (command === 'install-skill' && args.length === 1 && ['codex', 'claude'].includes(args[0])) {
      console.log(`Installed project skill: ${await installSkill(args[0])}`);
    } else if (command === 'import' && args.length === 1 && projectPath(args[0])) {
      console.log(JSON.stringify(await inspectProject(args[0])));
    } else if (command === 'preview' && args.length === 1 && projectPath(args[0])) {
      const { preview } = await import('./preview.mjs');
      await preview(args[0]);
    } else if (command === 'release-plan' && args.length === 3 && projectPath(args[0]) &&
      args[1] === '--target' && releaseTargets.includes(args[2])) {
      console.log(JSON.stringify(await planRelease(args[0], args[2])));
    } else if (command === 'mcp' && (args.length === 0 ||
      (args.length === 2 && args[0] === '--project' && projectPath(args[1])))) {
      const { serve } = await import('./mcp.mjs');
      await serve(args[1]);
    } else if (command === 'player-mcp') {
      const code = process.env.BAGLE_PLAYER_PAIR_CODE;
      delete process.env.BAGLE_PLAYER_PAIR_CODE;
      if (args.length !== 1) {
        console.error('Usage: set BAGLE_PLAYER_PAIR_CODE privately, then run bagle-kit player-mcp <loopback-url>');
        return 2;
      }
      const { servePlayerMcp } = await import('./player/mcp.mjs');
      await servePlayerMcp(args[0], code);
    } else if (command === 'verify') {
      let input;
      try {
        input = parseVerify(args);
      } catch (error) {
        console.error(`bagle-kit verify: ${error.message}`);
        return 2;
      }
      return verify(input);
    } else {
      console.error(help);
      return 2;
    }
    return 0;
  } catch (error) {
    const projectCommand = command === 'import' || command === 'preview' || command === 'release-plan' ||
      (command === 'mcp' && args[0] === '--project');
    const message = projectCommand && !(error instanceof ProjectError) ? 'Project operation failed.' : error.message;
    console.error(`bagle-kit ${command}: ${message}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
