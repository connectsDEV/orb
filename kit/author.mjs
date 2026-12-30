import { constants } from 'node:fs';
import { access, copyFile, lstat, mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { exampleDigest, manifestDigest, parameter, rules } from './proof.mjs';

const starter = new URL('./examples/council/', import.meta.url);
const starterFiles = ['index.html', 'client.mjs', 'game.mjs', 'council.css'];
const skill = 'bagle-game-kit';
const proofFiles = ['pk.bin', 'verification_key.json', 'vk-contract.json'];
const prover = new URL(`../artifacts/verdict-prover${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url);

export async function doctor() {
  const [major, minor, patch] = process.versions.node.split('.').map(Number);
  const supported = major > 26 || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)));
  const parameters = Object.fromEntries(proofFiles.map(name => {
    try {
      parameter(name);
      return [name, 'pinned'];
    } catch (error) {
      return [name, error.code === 'ENOENT' ? 'missing parameter or manifest' : 'unreadable or pin mismatch'];
    }
  }));
  const proverAvailable = await stat(prover).then(async file => {
    if (!file.isFile()) return false;
    await access(prover, constants.X_OK);
    return true;
  }).catch(() => false);
  return {
    node: process.versions.node, supported, rules, manifestDigest, parameters, proverAvailable,
    free: supported,
    offlineVerification: supported && parameters['verification_key.json'] === 'pinned',
    localProof: supported && proverAvailable && proofFiles.every(name => parameters[name] === 'pinned'),
  };
}

export async function template() {
  const files = await Promise.all(starterFiles.map(async name => [name, await readFile(new URL(name, starter), 'utf8')]));
  return { rules, files: Object.fromEntries(files) };
}

export async function verifyExample() {
  const { verifyLocal } = await import('./verify.mjs');
  const bytes = await readFile(new URL('./evidence/local.json', import.meta.url));
  const context = await verifyLocal(bytes, exampleDigest);
  return { status: 'valid', context, sha256: exampleDigest, ledgerInclusion: 'not checked' };
}

async function directory(path, allowExisting, label) {
  try {
    await mkdir(path);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!allowExisting) throw new Error(`${label}: already exists.`);
    if (!(await lstat(path)).isDirectory()) throw new Error(`${label}: expected a real directory.`);
  }
}

export async function init(directoryName) {
  const destination = resolve(directoryName);
  await directory(destination, true, 'Starter destination');
  if ((await readdir(destination)).length) throw new Error('Starter destination must be empty. No files were overwritten.');
  for (const name of starterFiles) await copyFile(new URL(name, starter), resolve(destination, name), constants.COPYFILE_EXCL);
  return destination;
}

export async function installSkill(target) {
  const parent = resolve(target === 'codex' ? '.agents' : '.claude');
  const skills = resolve(parent, 'skills');
  const destination = resolve(skills, skill);
  const source = new URL(`./skills/${skill}/`, import.meta.url);
  const entries = await readdir(source, { withFileTypes: true });
  if (entries.length !== 1 || entries[0].name !== 'SKILL.md' || !entries[0].isFile()) {
    throw new Error('Unexpected Kit skill contents.');
  }
  await directory(parent, true, 'Project skill parent');
  await directory(skills, true, 'Project skills');
  await directory(destination, false, 'Bagle skill');
  await copyFile(new URL('SKILL.md', source), resolve(destination, 'SKILL.md'), constants.COPYFILE_EXCL);
  return destination;
}
