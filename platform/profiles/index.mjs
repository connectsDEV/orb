import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { exact, scopeFor, scopeValues, sha256, identifier, digest } from './scope.mjs';

const ENGINE = 'groth16-bn254/snarkjs-0.8.1';
const BINDING = 'bagle/profile-binding/v1';
const EVIDENCE = 'bagle/profile-evidence/v1';
const MAX_BYTES = 16384;
const MAX_INPUTS = 32;
const MAX_SCALAR = 21888242871839275222246405745257275088548364400416034343698204186575808495616n;
const MAX_COORDINATE = 21888242871839275222246405745257275088696311157297823662689037894645226208582n;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const scalar = (value, max = MAX_SCALAR) => typeof value === 'string' && /^(?:0|[1-9][0-9]{0,76})$/.test(value) && BigInt(value) <= max;
const coordinate = value => scalar(value, MAX_COORDINATE);

function array(value, length, check) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
      value.length !== length || Reflect.ownKeys(value).length !== length + 1) return false;
  for (let i = 0; i < length; i++) {
    const entry = Object.getOwnPropertyDescriptor(value, i);
    if (!entry?.enumerable || !Object.hasOwn(entry, 'value') || !check(entry.value)) return false;
  }
  return true;
}

const pair = value => array(value, 2, coordinate);
const triplet = value => array(value, 3, pair);
const g1 = value => array(value, 3, coordinate) && value[2] === '1';
const g2 = value => triplet(value) && value[2][0] === '1' && value[2][1] === '0';

function fromBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_BYTES) throw new Error('Invalid public artifact size.');
  return utf8.decode(bytes);
}

function parsePublicJson(text) {
  // Check member names before JSON.parse can discard duplicates or normalize escapes.
  // Consume entire strings so syntax inside string values cannot affect object nesting.
  const objects = [];
  const colon = /[ \t\r\n]*:/y;
  for (const match of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}]/g)) {
    const token = match[0];
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else {
      colon.lastIndex = match.index + token.length;
      if (!colon.test(text)) continue;
      const members = objects.at(-1);
      if (!members) throw new Error('Invalid public JSON member.');
      if (token.includes('\\')) throw new Error('Escaped public JSON member name.');
      if (members.has(token)) throw new Error('Duplicate public JSON member name.');
      members.add(token);
    }
  }
  return JSON.parse(text, (_name, value, context) => {
    if (typeof value === 'number' && (!Number.isSafeInteger(value) || context.source !== String(value))) {
      throw new Error('Public metadata requires a canonical safe integer.');
    }
    return value;
  });
}

export function parsePublicProfileJson(bytes) {
  return parsePublicJson(fromBytes(bytes));
}

function versionId(ruleId, version) {
  if (!identifier(ruleId) || !Number.isSafeInteger(version) || version < 1) {
    throw new Error('Invalid proof profile identity.');
  }
  if (ruleId === 'plurality-7-v1' || ruleId === 'lap-target-3-v1') throw new Error('Reserved proof profile identity.');
  return `${ruleId}/${version}`;
}

function reviewedRule(definition, keyBytes) {
  exact(definition, ['ruleId', 'version', 'sourceSha256', 'setupId', 'publicInputs']);
  const { ruleId, version, sourceSha256, setupId, publicInputs } = definition;
  const id = versionId(ruleId, version);
  if (!digest(sourceSha256) || !identifier(setupId) || !Array.isArray(publicInputs) ||
      publicInputs.length < 1 || publicInputs.length > MAX_INPUTS) throw new Error('Invalid proof profile definition.');
  const names = new Set();
  const fields = [];
  if (!array(publicInputs, publicInputs.length, entry => {
    exact(entry, ['name', 'min', 'max']);
    const { name, min, max } = entry;
    if (!identifier(name) || names.has(name) || !scalar(min) || !scalar(max) || BigInt(min) > BigInt(max)) return false;
    names.add(name);
    fields.push({ name, min, max });
    return true;
  })) throw new Error('Invalid proof profile public inputs.');
  const keyText = fromBytes(keyBytes);
  const key = parsePublicJson(keyText);
  const keyFields = ['protocol', 'curve', 'nPublic', 'vk_alpha_1', 'vk_beta_2', 'vk_gamma_2', 'vk_delta_2', 'IC'];
  if (Object.hasOwn(key ?? {}, 'vk_alphabeta_12')) {
    keyFields.push('vk_alphabeta_12');
    if (!array(key.vk_alphabeta_12, 2, triplet)) throw new Error('Malformed verification key.');
  }
  exact(key, keyFields);
  const nPublic = fields.length + 2;
  if (key.protocol !== 'groth16' || key.curve !== 'bn254' || key.nPublic !== nPublic ||
      !g1(key.vk_alpha_1) || !g2(key.vk_beta_2) || !g2(key.vk_gamma_2) || !g2(key.vk_delta_2) ||
      !array(key.IC, nPublic + 1, g1) || String(key.vk_gamma_2) === String(key.vk_delta_2)) {
    throw new Error('Malformed verification key.');
  }
  const reviewSha256 = sha256(['bagle/profile-review/v1', ENGINE, ruleId, version, sourceSha256, setupId,
    fields.map(({ name, min, max }) => [name, min, max]), createHash('sha256').update(keyText, 'utf8').digest('hex')]);
  return { id, ruleId, version, reviewSha256, fields, key };
}

// A fingerprint for review, not a finding that the source, statement or setup is safe.
export function profileReviewDigest({ definition, keyBytes }) {
  return reviewedRule(definition, keyBytes).reviewSha256;
}

function bindingFor(rule, scope) {
  scope = scopeFor(scope);
  const { ruleId, version, reviewSha256 } = rule;
  return Object.freeze({ format: BINDING, ruleId, version, reviewSha256, scope,
    contextSha256: sha256([BINDING, ruleId, version, reviewSha256, ...scopeValues(scope)]) });
}

function checkedBinding(binding) {
  exact(binding, ['format', 'ruleId', 'version', 'reviewSha256', 'scope', 'contextSha256']);
  versionId(binding.ruleId, binding.version);
  if (binding.format !== BINDING || !digest(binding.reviewSha256)) throw new Error('Invalid proof profile binding.');
  const expected = bindingFor(binding, binding.scope);
  if (binding.contextSha256 !== expected.contextSha256) throw new Error('Proof profile context mismatch.');
  return expected;
}

const halves = hex => [BigInt(`0x${hex.slice(0, 32)}`).toString(), BigInt(`0x${hex.slice(32)}`).toString()];

export function contextSignals(binding) {
  return halves(checkedBinding(binding).contextSha256);
}

function checkedProof(proof) {
  exact(proof, ['protocol', 'curve', 'pi_a', 'pi_b', 'pi_c']);
  if (proof.protocol !== 'groth16' || proof.curve !== 'bn254' || !g1(proof.pi_a) || !g2(proof.pi_b) || !g1(proof.pi_c)) {
    throw new Error('Malformed proof profile proof.');
  }
  return { protocol: 'groth16', curve: 'bn254', pi_a: [...proof.pi_a], pi_b: proof.pi_b.map(p => [...p]), pi_c: [...proof.pi_c] };
}

let verifierReady = Promise.resolve();
function verifyOffline(workerData) {
  const result = verifierReady.then(() => new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./verifier.mjs', import.meta.url), { workerData, execArgv: [] });
    worker.once('error', reject);
    worker.once('exit', code => reject(new Error(`Offline proof verifier exited (${code}).`)));
    worker.once('message', resolve);
  }));
  verifierReady = result.catch(() => {});
  return result;
}

export function createProfileRegistry({ reviews }) {
  const allowed = new Map();
  const registered = new Map();
  for (const review of reviews) {
    exact(review, ['ruleId', 'version', 'reviewSha256', 'state']);
    const { ruleId, version, reviewSha256, state } = review;
    const id = versionId(ruleId, version);
    if (!digest(reviewSha256) || !['active', 'retired'].includes(state) || allowed.has(id)) throw new Error('Invalid proof profile review policy.');
    allowed.set(id, { reviewSha256, state });
  }

  function active(id) {
    const review = allowed.get(id);
    if (review?.state === 'retired') throw new Error('Proof profile retired.');
    if (!review) throw new Error('Proof profile not reviewed.');
    return review;
  }

  function registeredRule(id) {
    active(id);
    const rule = registered.get(id);
    if (!rule) throw new Error('Proof profile not registered.');
    return rule;
  }

  function publicEvidence(evidence, binding, rule) {
    exact(evidence, ['format', 'binding', 'publicInputs', 'proof']);
    if (evidence.format !== EVIDENCE || checkedBinding(evidence.binding).contextSha256 !== binding.contextSha256) {
      throw new Error('Proof profile context mismatch.');
    }
    exact(evidence.publicInputs, rule.fields.map(({ name }) => name));
    const inputs = rule.fields.map(({ name, min, max }) => {
      const value = evidence.publicInputs[name];
      if (!scalar(value) || BigInt(value) < BigInt(min) || BigInt(value) > BigInt(max)) throw new Error('Proof profile public input out of range.');
      return [name, value];
    });
    return { format: EVIDENCE, binding, publicInputs: Object.fromEntries(inputs), proof: checkedProof(evidence.proof) };
  }

  return Object.freeze({
    register(candidate) {
      const { ruleId, version } = candidate.definition;
      const id = versionId(ruleId, version);
      const review = active(id);
      if (registered.has(id)) throw new Error('Proof profile already registered.');
      const rule = reviewedRule(candidate.definition, candidate.keyBytes);
      if (rule.id !== id || rule.reviewSha256 !== review.reviewSha256) throw new Error('Proof profile review mismatch.');
      registered.set(id, rule);
      return rule.reviewSha256;
    },
    bind({ ruleId, version, scope }) {
      return bindingFor(registeredRule(versionId(ruleId, version)), scope);
    },
    retire(ruleId, version) {
      const id = versionId(ruleId, version);
      if (!allowed.has(id)) throw new Error('Proof profile not reviewed.');
      allowed.get(id).state = 'retired';
      registered.delete(id);
    },
    encodeEvidence(binding, publicInputs, proof) {
      binding = checkedBinding(binding);
      const rule = registeredRule(versionId(binding.ruleId, binding.version));
      if (binding.reviewSha256 !== rule.reviewSha256) throw new Error('Proof profile review mismatch.');
      return Buffer.from(JSON.stringify(publicEvidence({ format: EVIDENCE, binding, publicInputs, proof }, binding, rule)) + '\n');
    },
    async verify(evidence, expectedBinding) {
      const binding = checkedBinding(expectedBinding);
      const id = versionId(binding.ruleId, binding.version);
      const rule = registeredRule(id);
      if (binding.reviewSha256 !== rule.reviewSha256) throw new Error('Proof profile review mismatch.');
      const text = evidence instanceof Uint8Array ? fromBytes(evidence) : undefined;
      const record = publicEvidence(text === undefined ? evidence : parsePublicJson(text), binding, rule);
      if (text !== undefined && text !== JSON.stringify(record) + '\n') throw new Error('Proof evidence is not canonical.');
      const signals = [...halves(binding.contextSha256), ...rule.fields.map(({ name }) => record.publicInputs[name])];
      if (await verifyOffline({ key: rule.key, signals, proof: record.proof }) !== true) throw new Error('Invalid proof profile proof.');
      active(id);
      return Object.freeze({ status: 'valid', contextSha256: binding.contextSha256 });
    },
  });
}
