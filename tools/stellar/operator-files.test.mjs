import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StrKey } from '@stellar/stellar-sdk';
import { openFiles } from './operator-files.mjs';
import { ChannelJournal } from './journal.mjs';

const release = '1'.repeat(32);
const anotherRelease = '2'.repeat(32);
const digest = '3'.repeat(64);
const deposit = '4'.repeat(64);
const secondDeposit = '5'.repeat(64);
const freshDeposit = '6'.repeat(64);
const instance = StrKey.encodeContract(Buffer.alloc(32,7));

const windows = process.platform === 'win32';
function runPowerShell(code,input) {
  const shell = join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  return spawnSync(shell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],{
    input:Buffer.from(JSON.stringify(input),'utf16le').toString('base64'), windowsHide:true,
  }).status;
}

function makeFixturePrivate(path) {
  assert.equal(runPowerShell(`
$ErrorActionPreference = 'Stop'
$path = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($identity)
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
Set-Acl -LiteralPath $path -AclObject $acl
`,path),0);
}

function setup(t) {
  const temp = realpathSync(tmpdir());
  // The host can grant other accounts write access to the entire Windows profile, including Temp.
  const parent = mkdtempSync(join(windows ? parse(temp).root : temp,'bagle-operator-'));
  const root = join(parent, 'private');
  const opened = [];
  t.after(() => {
    for (const files of opened) files.close();
    rmSync(parent, {recursive:true,force:true});
  });
  if (windows) makeFixturePrivate(parent);
  function open(id = release, pin = digest, directory = root, flags) {
    const files = openFiles(directory, id, pin, flags);
    opened.push(files);
    return files;
  }
  return {parent,root,open};
}

function initializeRun(files) {
  for (const path of [files.campaignPath,files.path('channel.sqlite')]) {
    const ready = new DatabaseSync(path);
    try { ready.exec('CREATE TABLE IF NOT EXISTS example (value TEXT)'); }
    finally { ready.close(); }
  }
}

test('the private root has one operator across all runs, including from a second process', t => {
  const {root,open} = setup(t);
  const files = open();
  assert.equal(files.campaignPath,join(root,'campaign.sqlite'));
  const moduleUrl = new URL('./operator-files.mjs', import.meta.url).href;
  const command = 'const {openFiles} = await import(process.argv[1]); try { openFiles(...process.argv.slice(2)).close(); } catch { process.exitCode = 2; }';
  const child = () => spawnSync(process.execPath, ['--input-type=module','-e',command,moduleUrl,root,anotherRelease,digest]);
  assert.equal(child().status,2);
  files.close();
  assert.equal(child().status,0);
});

test('live and offline modes cannot share campaign or identity files, even across release IDs', t => {
  const {parent,root,open} = setup(t);
  const fixtureRoot = join(parent,'fixture');
  const mode = {mode:'synthetic-offline'};
  const pins = {capStroops:'100',resetAnchor:{ledger:'1'}};
  const historical = open();
  new ChannelJournal(historical.path('channel.sqlite'),pins).close();
  initializeRun(historical);
  historical.close();
  assert.throws(() => open(anotherRelease,digest,root,mode));
  assert.equal(statSync(join(root,anotherRelease),{throwIfNoEntry:false}),undefined);
  // Legacy live stores had no root pin, but their established journals are live.
  rmSync(join(root,'operator.mode'));
  assert.throws(() => open(anotherRelease,digest,root,mode));
  open(anotherRelease).close();

  const fixture = open(release,digest,fixtureRoot,mode);
  new ChannelJournal(fixture.path('channel.sqlite'),{...pins,syntheticFixture:true}).close();
  initializeRun(fixture);
  fixture.close();
  assert.throws(() => open(anotherRelease,digest,fixtureRoot));
  assert.equal(statSync(join(fixtureRoot,anotherRelease),{throwIfNoEntry:false}),undefined);
  open(anotherRelease,digest,fixtureRoot,mode).close();
  // A pre-marker fixture journal must not be mistaken for a legacy live root.
  rmSync(join(fixtureRoot,'operator.mode'));
  assert.throws(() => open('7'.repeat(32),digest,fixtureRoot));
  assert.equal(statSync(join(fixtureRoot,'7'.repeat(32)),{throwIfNoEntry:false}),undefined);
});

test('a legacy live root recovers a hot channel rollback journal before pinning its mode', t => {
  const {root,open} = setup(t);
  const files = open();
  const path = files.path('channel.sqlite');
  const pins = {capStroops:'100',resetAnchor:{ledger:'1'}};
  new ChannelJournal(path,pins).close();
  initializeRun(files);
  files.close();
  rmSync(join(root,'operator.mode'));
  const crash = spawnSync(process.execPath,['--input-type=module','-e',`
    import { DatabaseSync } from 'node:sqlite';
    import { writeSync } from 'node:fs';
    const channel = new DatabaseSync(process.argv[1]);
    channel.exec(\`
      PRAGMA cache_size = 1;
      BEGIN IMMEDIATE;
      UPDATE channel SET pins = '{"syntheticFixture":true}';
      INSERT INTO example VALUES (zeroblob(400000));
    \`);
    writeSync(1,'dirty transaction');
    process.kill(process.pid,'SIGKILL');
  `,path],{encoding:'utf8',timeout:30_000});
  assert.equal(crash.stdout,'dirty transaction',crash.stderr);
  // A spill made the journal hot, not just an empty or inactive sidecar.
  const reader = new DatabaseSync(path,{readOnly:true});
  try { assert.throws(() => reader.prepare('SELECT pins FROM channel').get(), /readonly|read-only/i); }
  finally { reader.close(); }
  assert.throws(() => open(anotherRelease,digest,root,{mode:'synthetic-offline'}));
  open(anotherRelease).close();
  assert.equal(statSync(`${path}-journal`,{throwIfNoEntry:false}),undefined);
  const channel = new ChannelJournal(path,pins);
  try { assert.equal(channel.read().phase,'initial'); }
  finally { channel.close(); }
});

test('interrupted mode publication never grants a fixture access to a legacy live root', t => {
  const {root,open} = setup(t);
  const files = open();
  new ChannelJournal(files.path('channel.sqlite'),{capStroops:'100',resetAnchor:{ledger:'1'}}).close();
  initializeRun(files);
  files.close();
  rmSync(join(root,'operator.mode'));
  const pending = join(root,'operator.mode.pending');
  writeFileSync(pending,'unknown',{mode:0o600});
  assert.throws(() => open());
  assert.equal(readFileSync(pending,'utf8'),'unknown');
  writeFileSync(pending,'synthetic-offline');
  assert.throws(() => open(anotherRelease,digest,root,{mode:'synthetic-offline'}));
  assert.equal(readFileSync(pending,'utf8'),'synthetic-offline');
  writeFileSync(pending,'liv');
  open().close();
  rmSync(join(root,'operator.mode'));
  writeFileSync(pending,'',{mode:0o600});
  open().close();
  assert.equal(statSync(pending,{throwIfNoEntry:false}),undefined);
  assert.throws(() => open(anotherRelease,digest,root,{mode:'synthetic-offline'}));
});

test('an unbound empty legacy sibling cannot strand a healthy channel or reopen as a new one', t => {
  const {root,open} = setup(t);
  const first = open();
  const pins = {capStroops:'100',resetAnchor:{ledger:'1'}};
  new ChannelJournal(first.path('channel.sqlite'),pins).close();
  initializeRun(first);
  first.bindPair(deposit,secondDeposit);
  first.close();

  const other = open(anotherRelease);
  const emptyPath = other.path('channel.sqlite');
  writeFileSync(emptyPath,'',{mode:0o600});
  other.close();
  rmSync(join(root,'operator.mode'));

  open().close();
  rmSync(join(root,'operator.mode'));
  const sidecar = `${emptyPath}-journal`;
  writeFileSync(sidecar,'unknown',{mode:0o600});
  assert.throws(() => open());
  writeFileSync(sidecar,'');
  const resumed = open();
  const original = new ChannelJournal(resumed.path('channel.sqlite'),pins);
  try { assert.equal(original.read().phase,'initial'); }
  finally { original.close(); resumed.close(); }
  assert.throws(() => open(anotherRelease));
});

test('an untouched legacy channel can resume after table creation but an orphaned binding cannot', t => {
  const {root,open} = setup(t);
  const files = open();
  const path = files.path('channel.sqlite');
  initializeRun(files);
  {
    using channel = new DatabaseSync(path);
    channel.exec(`CREATE TABLE channel (
      id INTEGER PRIMARY KEY CHECK (id=1), pins TEXT NOT NULL, state TEXT NOT NULL);
      CREATE TABLE accepted (authorization TEXT PRIMARY KEY NOT NULL);`);
  }
  files.bindPair(deposit,secondDeposit);
  files.close();
  rmSync(join(root,'operator.mode'));
  assert.throws(() => open());
  assert.equal(statSync(join(root,'operator.mode'),{throwIfNoEntry:false}),undefined);
  for (const hash of [deposit,secondDeposit]) rmSync(join(root,'deposits',hash));
  const recovered = open();
  const channel = new ChannelJournal(recovered.path('channel.sqlite'),{capStroops:'100',resetAnchor:{ledger:'1'}});
  try { assert.equal(channel.read().phase,'initial'); }
  finally { channel.close(); }
});

test('run files are at fixed paths, immutable, and reopen only under the same approved digest', t => {
  const {root,open} = setup(t);
  const files = open();
  const channelPath = files.path('channel.sqlite');
  initializeRun(files);
  assert.ok(isAbsolute(channelPath));
  assert.equal(channelPath,join(root,release,'channel.sqlite'));
  assert.equal(files.read('release.operation.json'),null);
  const bytes = Buffer.from('unsigned operation\n');
  files.write('release.operation.json',bytes);
  assert.throws(() => files.write('release.operation.json',Buffer.from('different operation')));
  assert.deepEqual(files.read('release.operation.json'),bytes);
  files.close();
  assert.throws(() => open(release,'5'.repeat(64)));
  const resumed = open();
  assert.deepEqual(resumed.read('release.operation.json'),bytes);
  resumed.close();
  writeFileSync(channelPath,'');
  assert.throws(() => open());
  rmSync(channelPath);
  assert.throws(() => open());
});

test('deposit pairs and channels are exclusive across runs without consuming half a conflicting pair', t => {
  const {open} = setup(t);
  const files = open();
  initializeRun(files);
  assert.throws(() => files.bindPair(deposit,deposit));
  files.bindPair(deposit,secondDeposit);
  files.bindChannel(instance);
  files.close();
  const other = open(anotherRelease);
  initializeRun(other);
  assert.throws(() => other.bindPair(freshDeposit,deposit));
  assert.throws(() => other.bindChannel(instance));
  const badInstance = instance.slice(0,-1)+(instance.endsWith('A') ? 'B' : 'A');
  assert.throws(() => other.bindChannel(badInstance));
  other.close();
  const resumed = open();
  resumed.bindPair(deposit,secondDeposit);
  resumed.bindPair(freshDeposit,secondDeposit);
  resumed.bindChannel(instance);
  resumed.close();
  writeFileSync(files.campaignPath,'');
  assert.throws(() => open());
  rmSync(files.campaignPath);
  assert.throws(() => open('7'.repeat(32)));
});

test('operator files reject unknown, escaping, linked, and checkout paths', t => {
  const {parent,root,open} = setup(t);
  const files = open();
  for (const name of ['../channel.sqlite','channel.sqlite:alt','CHANNEL.SQLITE','private.json','./started']) {
    assert.throws(() => files.path(name));
    assert.throws(() => files.read(name));
    assert.throws(() => files.write(name,Buffer.from('data')));
  }
  assert.throws(() => files.bindPair('../'+deposit,secondDeposit));
  const shared = join(parent,'outside');
  writeFileSync(shared,'outside');
  const destination = files.path('started');
  linkSync(shared,destination);
  assert.throws(() => files.read('started'));
  assert.throws(() => files.write('started',Buffer.from('spent')));
  files.close();
  assert.throws(() => open());
  const alias = join(parent,'alias');
  symlinkSync(root,alias,process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => open(release,digest,join(alias,'child')));
  assert.throws(() => open(release,digest,resolve('tools','stellar','private')));
});

test('POSIX directories and immutable files are private and an unsafe existing root is refused', {skip:process.platform === 'win32'}, t => {
  const {root,open} = setup(t);
  mkdirSync(root,{mode:0o700});
  chmodSync(root,0o775);
  assert.throws(() => open());
  chmodSync(root,0o700);
  const files = open();
  files.write('recorded.json',Buffer.from('{}'));
  for (const path of [root,join(root,'deposits'),join(root,release)]) assert.equal(statSync(path).mode & 0o777,0o700);
  for (const path of [join(root,'owner.sqlite'),files.path('recorded.json')]) assert.equal(statSync(path).mode & 0o777,0o600);
  chmodSync(files.path('recorded.json'),0o644);
  assert.throws(() => files.read('recorded.json'));
});

test('Windows directories and immutable files grant access only to the current SID', {skip:process.platform !== 'win32'}, t => {
  const {root,open} = setup(t);
  const files = open();
  initializeRun(files);
  files.write('recorded.json',Buffer.from('{}'));
  const script = `
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$paths = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
foreach ($path in $paths) {
  $acl = Get-Acl -LiteralPath $path
  if ((Get-Item -LiteralPath $path).PSIsContainer -and $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid) { exit 2 }
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if ($rules.Count -eq 0 -or @($rules | Where-Object { $_.IdentityReference.Value -ne $sid }).Count -ne 0) { exit 3 }
}
`;
  const paths = [root,join(root,'deposits'),join(root,'channels'),join(root,release),join(root,'owner.sqlite'),files.path('recorded.json')];
  assert.equal(runPowerShell(script,paths),0);
  files.close();
  const icacls = join(process.env.SystemRoot,'System32','icacls.exe');
  assert.equal(spawnSync(icacls,[root,'/grant','*S-1-5-11:(RX)'],{windowsHide:true}).status,0);
  assert.throws(() => open());
});
