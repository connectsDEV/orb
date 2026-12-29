const ticket = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
const button = document.querySelector('button');
const status = document.querySelector('[role=status]');
const encode = raw => new Uint8Array(raw).toBase64({ alphabet: 'base64url', omitPadding: true });
async function post(path, payload) {
  const reply = await fetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fixture': ticket },
    credentials: 'omit', redirect: 'error', body: JSON.stringify(payload),
  });
  if (!reply.ok) throw new Error('Fixture refused.');
  return reply.json();
}

async function run({ challenge, holder }) {
  const registration = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON({
    challenge, rp: { id: 'localhost', name: 'Bagle offline test' },
    user: { id: holder, name: 'Synthetic participant', displayName: 'Synthetic participant' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }], attestation: 'none',
    authenticatorSelection: { userVerification: 'required', residentKey: 'required' }, timeout: 60_000,
  }) });
  let next = await post('/enroll', { id: registration.id, publicKey: encode(registration.response.getPublicKey()) });
  for (const phase of ['controls', 'expired', 'consent']) {
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(next.challenge);
    const assertion = await navigator.credentials.get({ publicKey });
    next = await post(`/${phase}`, assertion.toJSON());
  }
  status.textContent = next.status;
}

try {
  const fixture = await post('/setup', {});
  const { invocation, resourceFee, inclusionFee, obligation, revision } = fixture.intent;
  document.getElementById('terms').textContent = `Obligation: ${obligation} · policy ${revision}\n` +
    `Recipient: ${invocation.to}\nTest asset: ${invocation.contract}\n` +
    `Amount: ${invocation.amount} test units\nFee limits: ${resourceFee} resource + ${inclusionFee} inclusion (synthetic stroops)`;
  status.textContent = 'Ready for a virtual authenticator.';
  button.disabled = false;
  button.addEventListener('click', async () => {
    button.disabled = true;
    status.textContent = 'Checking synthetic challenges…';
    try { await run(fixture); }
    catch { status.textContent = 'Exercise refused. No payment was sent.'; }
  }, { once: true });
} catch { status.textContent = 'This exercise needs its trusted local driver.'; }
