import { spawnSync } from 'node:child_process';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { StrKey } from '@stellar/stellar-sdk';

const checkout = realpathSync(fileURLToPath(new URL('../../',import.meta.url)));
const windows = process.platform === 'win32';
const runId = /^[a-f0-9]{32}$/;
const digest = /^[a-f0-9]{64}$/;
const contractId = /^C[A-Z2-7]{55}$/;
const databases = new Set(['channel.sqlite','meter.sqlite']);
const immutable = new Set([
  'config.sha256','started','recorded.json',
  'deposit-a.json','deposit-b.json','release.json','open.json','close.json','close_start.json','refund.json',
  'release.operation.json','open.operation.json','close.operation.json','close_start.operation.json','refund.operation.json',
]);
const failure = () => new Error('Private operator storage is unavailable or conflicts with this run.');

const aclScript = `
$ErrorActionPreference = 'Stop'
$request = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sid = $identity.Value
# SYSTEM, Administrators and TrustedInstaller can manage the local Windows installation.
$trusted = @($sid, 'S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
$sidType = [Security.Principal.SecurityIdentifier]
$replacement = [int][Security.AccessControl.FileSystemRights]'Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership,WriteData,WriteAttributes,WriteExtendedAttributes'
$replacement = $replacement -bor 0x50000000 # GENERIC_ALL and GENERIC_WRITE
foreach ($entry in @($request.entries)) {
  $path = $entry.path
  if ($entry.kind -eq 'create') {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($identity)
    $acl.SetAccessRuleProtection($true, $false)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    [IO.DirectoryInfo]::new($path).Create($acl)
  }
  $attributes = [IO.File]::GetAttributes($path)
  if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Reparse point' }
  if ([bool]($attributes -band [IO.FileAttributes]::Directory) -ne ($entry.kind -ne 'file')) { throw 'File type' }
  $acl = Get-Acl -LiteralPath $path
  $owner = $acl.GetOwner($sidType).Value
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $raw.DiscretionaryAcl) { throw 'Missing DACL' }
  if ($entry.kind -eq 'ancestor') {
    if ($owner -notin $trusted) { throw 'Untrusted ancestor owner' }
    foreach ($rule in $raw.DiscretionaryAcl) {
      if ([int]$rule.AceFlags -band [int][Security.AccessControl.AceFlags]::InheritOnly) { continue }
      if ($rule.AceType -eq [Security.AccessControl.AceType]::AccessDenied) { continue }
      # Refuse grants that let someone replace an ancestor or alter its security. Mere creation of children is not replacement.
      if ($rule.AceType -ne [Security.AccessControl.AceType]::AccessAllowed -or
          ($rule.SecurityIdentifier.Value -notin $trusted -and ($rule.AccessMask -band $replacement))) { throw 'Untrusted ancestor grant' }
    }
  } else {
    # Windows can give newly created SQLite files the elevated token's default Administrators owner.
    if ($owner -ne $sid -and ($entry.kind -ne 'file' -or $owner -ne 'S-1-5-32-544')) { throw 'Private owner' }
    if ($raw.DiscretionaryAcl.Count -ne 1) { throw 'Private DACL' }
    $rule = $raw.DiscretionaryAcl[0]
    if ($rule.AceType -ne [Security.AccessControl.AceType]::AccessAllowed -or $rule.SecurityIdentifier.Value -ne $sid -or
        $rule.AccessMask -ne [int][Security.AccessControl.FileSystemRights]::FullControl) { throw 'Private grant' }
    if ($entry.kind -ne 'file' -and ([int]$rule.AceFlags -band 15) -ne 3) { throw 'Missing private inheritance' }
  }
}
`;
const encodedAcl = windows ? Buffer.from(aclScript,'utf16le').toString('base64') : null;

function windowsAcl(entries) {
  if (!entries.length) return;
  const {SystemRoot} = process.env;
  if (!SystemRoot || !isAbsolute(SystemRoot)) throw failure();
  const shell = join(SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const result = spawnSync(shell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encodedAcl],{
    env:{SystemRoot}, windowsHide:true, stdio:['pipe','ignore','ignore'], timeout:10000,
    input:Buffer.from(JSON.stringify({entries}),'utf16le').toString('base64'),
  });
  if (result.status !== 0) throw failure();
}

function stat(path) {
  return lstatSync(path,{throwIfNoEntry:false});
}

function syncDirectory(path) {
  if (windows) return; // Node cannot open a directory handle for flushing on Windows.
  const fd = openSync(path,'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function inside(parent, child) {
  const path = relative(parent,child);
  return path === '' || (path !== '..' && !path.startsWith('..'+sep) && !isAbsolute(path));
}

function privateRoot(directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory) ||
      directory.split(windows ? /[\\/]/ : '/').includes('..')) throw failure();
  const root = resolve(directory);
  if (inside(checkout,root) || inside(root,checkout)) throw failure();
  if (windows && (!/^[a-z]:\\/i.test(root) || /[:\x00-\x1f<>"|?*]/.test(root.slice(2)))) throw failure();

  const ancestors = [];
  for (let path = dirname(root); ; path = dirname(path)) {
    ancestors.push(path);
    if (path === dirname(path)) break;
  }
  ancestors.reverse();
  for (const path of [...ancestors,root]) {
    if (windows && path !== parse(path).root && (/[. ]$/.test(path) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(basename(path)))) throw failure();
    if (path === root) break;
    const status = stat(path);
    if (!status?.isDirectory()) throw failure();
    if (!windows && ((status.uid !== 0 && status.uid !== process.getuid()) ||
        ((status.mode & 0o022) !== 0 && (status.mode & 0o1000) === 0))) throw failure();
  }
  // Check aliases as well as the lexical path (e.g. Windows short names).
  const realParent = realpathSync(dirname(root));
  const full = join(realParent,basename(root));
  if (inside(checkout,full) || inside(full,checkout)) throw failure();
  ensureDirectories([root],ancestors);
  const canonical = realpathSync(root);
  if (inside(checkout,canonical) || inside(canonical,checkout)) throw failure();
  return canonical;
}

function ensureDirectories(paths, ancestors = []) {
  if (windows) {
    const entries = ancestors.map(path => ({path,kind:'ancestor'}));
    for (const path of paths) entries.push({path,kind:stat(path) ? 'directory' : 'create'});
    windowsAcl(entries);
  } else {
    for (const path of paths) ensurePosixDirectory(path);
  }
}

function ensurePosixDirectory(path) {
  let status = stat(path);
  if (status && !status.isDirectory()) throw failure();
  if (!status) {
    try { mkdirSync(path,{mode:0o700}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    status = stat(path);
    if (!status?.isDirectory()) throw failure();
    syncDirectory(dirname(path));
  }
  if (status.uid !== process.getuid() || (status.mode & 0o077) !== 0) throw failure();
}

function checkFile(path, database = false) {
  const status = stat(path);
  if (!status) return null;
  // SQLite may create a database with read bits for others. It is still only reachable through the private directory.
  if (!status.isFile() || status.nlink !== 1 || (!windows &&
      (status.uid !== process.getuid() || (status.mode & (database ? 0o022 : 0o077)) !== 0))) throw failure();
  return status;
}

function checkFiles(dir, names, isDatabase) {
  const found = new Map();
  for (const name of names) {
    const status = checkFile(join(dir,name),isDatabase(name));
    if (status) found.set(name,status);
  }
  if (windows) windowsAcl([...found.keys()].map(name => ({path:join(dir,name),kind:'file'})));
  return found;
}

function sidecars(database) { return ['-journal','-wal','-shm'].map(suffix => database+suffix); }

function exclusive(path, bytes) {
  const fd = openSync(path,'wx',0o600);
  try {
    writeFileSync(fd,bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  syncDirectory(dirname(path));
}

function runHistory(root) {
  return readdirSync(root).some(name => {
    if (!runId.test(name)) return false;
    const path = join(root,name);
    if (!stat(path)?.isDirectory()) throw failure();
    return readdirSync(path).some(file => file !== 'config.sha256');
  });
}

function boundTo(dir, names, pattern, releaseBytes) {
  for (const name of names) {
    if (!pattern.test(name)) throw failure();
    const path = join(dir,name);
    if (checkFile(path)?.size !== releaseBytes.length) throw failure();
    if (readFileSync(path).equals(releaseBytes)) return true;
  }
  return false;
}

function uninitializedChannel(root, dir, releaseId, database) {
  const names = new Set([database,...sidecars(database),'config.sha256']);
  const marker = checkFiles(dir,['config.sha256'],() => false);
  if (!marker.has('config.sha256') || !digest.test(readFileSync(join(dir,'config.sha256'),'ascii')) ||
      readdirSync(dir).some(name => !names.has(name))) return false;
  const releaseBytes = Buffer.from(releaseId,'ascii');
  for (const [index,pattern] of [['deposits',digest],['channels',contractId]]) {
    const path = join(root,index);
    if (!stat(path)?.isDirectory() || boundTo(path,readdirSync(path),pattern,releaseBytes)) return false;
  }
  return true;
}

function pinMode(root, files, name, mode) {
  const marker = join(root,name);
  const required = Buffer.from(mode,'ascii');
  if (files.has(name)) {
    if (!readFileSync(marker).equals(required)) throw failure();
    return;
  }
  // An interrupted first pin is not authority. Under the exclusive owner
  // lock discard only our private staging file and classify the root anew.
  const staging = `${name}.pending`;
  const pending = join(root,staging);
  const interrupted = checkFiles(root,[staging],() => false).get(staging);
  if (interrupted) {
    if (interrupted.size > 'synthetic-offline'.length) throw failure();
    const prefix = readFileSync(pending);
    if (!['live','synthetic-offline'].some(value => Buffer.from(value).subarray(0,prefix.length).equals(prefix)))
      throw failure();
  }
  const names = readdirSync(root).filter(entry => entry !== staging);
  if (mode === 'synthetic-offline') {
    // Unmarked roots might predate the mode marker. Never adopt them for fixtures.
    if (names.some(name => name !== 'owner.sqlite' && !sidecars('owner.sqlite').includes(name))) throw failure();
  } else {
    // Legacy live roots can migrate in place. A previous synthetic journal
    // still identifies itself, even if the root marker was never present.
    for (const run of names.filter(name => runId.test(name))) {
      const dir = join(root,run);
      if (!stat(dir)?.isDirectory()) throw failure();
      const db = 'channel.sqlite';
      const channels = checkFiles(dir,[db,...sidecars(db)],() => true);
      if (!channels.has(db)) {
        if (channels.size) throw failure();
        continue;
      }
      if (!channels.get(db).size) {
        // A crash can leave an unbound sibling between file creation and
        // schema setup. It has no mode to adopt. Its own open still fails
        // the history check below; don't strand a healthy operator run.
        const initial = channels.size === 1 ||
          (channels.size === 2 && channels.get(`${db}-journal`)?.size === 0);
        if (initial && uninitializedChannel(root,dir,run,db)) continue;
        throw failure();
      }
      // The private owner lock is held and this file was verified above. SQLite
      // may need write access to roll back an interrupted legacy transaction.
      using channel = new DatabaseSync(join(dir,db),{timeout:0});
      const rows = channel.prepare('SELECT id,pins FROM channel LIMIT 2').all();
      if (!rows.length && uninitializedChannel(root,dir,run,db)) {
        const accepted = channel.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'accepted'").get();
        if (!accepted || !channel.prepare('SELECT 1 FROM accepted LIMIT 1').get()) continue;
      }
      if (rows.length !== 1 || rows[0].id !== 1 || Object.hasOwn(JSON.parse(rows[0].pins),'syntheticFixture')) throw failure();
    }
  }
  if (interrupted) unlinkSync(pending);
  exclusive(pending,required);
  renameSync(pending,marker);
  syncDirectory(root);
}

// The historical operator uses the live storage mode, including when it checks
// captures through an offline test boundary. Only the fixture adapter opts out.
export function openFiles(directory, releaseId, approvedDigest, {mode = 'live'} = {}) {
  let lock;
  try {
    if (typeof releaseId !== 'string' || !runId.test(releaseId) ||
        typeof approvedDigest !== 'string' || !digest.test(approvedDigest) ||
        (mode !== 'live' && mode !== 'synthetic-offline')) throw failure();
    const root = privateRoot(directory);
    const owner = 'owner.sqlite';
    const campaign = 'campaign.sqlite';
    const ownerDb = join(root,owner);
    const ownerFiles = checkFiles(root,[owner,...sidecars(owner)],name => name !== owner);
    if (!ownerFiles.has(owner)) {
      if (ownerFiles.size) throw failure();
      try { exclusive(ownerDb,Buffer.alloc(0)); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    lock = new DatabaseSync(ownerDb,{timeout:0});
    // Keep this transaction open for the lifetime of the interactive operator, not a single command.
    lock.exec('BEGIN EXCLUSIVE');
    const modeFile = 'operator.mode';
    const rootFiles = checkFiles(root,[modeFile,campaign,...sidecars(campaign)],name => name !== modeFile);
    pinMode(root,rootFiles,modeFile,mode);
    const campaignFileCount = rootFiles.size - Number(rootFiles.has(modeFile));
    const deposits = join(root,'deposits');
    const channels = join(root,'channels');
    const run = join(root,releaseId);
    ensureDirectories([deposits,channels,run]);
    const found = checkFiles(run,[...immutable,...databases,...[...databases].flatMap(sidecars)],name => !immutable.has(name));
    const config = 'config.sha256';
    const releaseBytes = Buffer.from(releaseId,'ascii');
    const history = [...found.keys()].some(name => name !== config);
    const channelReady = (found.get('channel.sqlite')?.size ?? 0) > 0;
    const campaignReady = (rootFiles.get(campaign)?.size ?? 0) > 0;
    if (history && (!found.has(config) || !channelReady || !campaignReady)) throw failure();
    if (!channelReady || !campaignReady) {
      const depositNames = readdirSync(deposits), channelNames = readdirSync(channels);
      if (!campaignReady && (depositNames.length || channelNames.length || campaignFileCount || runHistory(root))) throw failure();
      if (!channelReady && (boundTo(deposits,depositNames,digest,releaseBytes) ||
          boundTo(channels,channelNames,contractId,releaseBytes))) throw failure();
    }
    if (!found.has('meter.sqlite') && sidecars('meter.sqlite').some(name => found.has(name))) throw failure();
    const marker = join(run,config);
    const digestBytes = Buffer.from(approvedDigest,'ascii');
    if (found.has(config)) {
      if (!readFileSync(marker).equals(digestBytes)) throw failure();
    } else exclusive(marker,digestBytes);

    function file(name) {
      if (!lock.isOpen || (!immutable.has(name) && !databases.has(name))) throw failure();
      return join(run,name);
    }
    function safely(fn) {
      try { return fn(); } catch { throw failure(); }
    }
    function bind(dir,names) {
      if (!lock.isOpen || !checkFile(join(root,campaign),true)?.size ||
          !checkFile(join(run,'channel.sqlite'),true)?.size) throw failure();
      const existing = checkFiles(dir,names,() => false);
      for (const [name,status] of existing) {
        if (status.size !== releaseBytes.length || !readFileSync(join(dir,name)).equals(releaseBytes)) throw failure();
      }
      // Validate the entire binding before claiming anything; recovery can re-import a partially flushed pair for this run only.
      for (const name of names) if (!existing.has(name)) exclusive(join(dir,name),releaseBytes);
    }
    return Object.freeze({
      path(name) {
        return safely(() => {
          const path = file(name);
          const database = databases.has(name);
          checkFile(path,database);
          if (database) for (const sidecar of sidecars(name)) checkFile(join(run,sidecar),true);
          return path;
        });
      },
      read(name) {
        return safely(() => {
          const path = file(name);
          return checkFile(path,databases.has(name)) ? readFileSync(path) : null;
        });
      },
      write(name,bytes) {
        safely(() => {
          const path = file(name);
          if (name === config || !immutable.has(name) || !(bytes instanceof Uint8Array)) throw failure();
          exclusive(path,bytes);
        });
      },
      bindPair(hashA,hashB) {
        safely(() => {
          if (typeof hashA !== 'string' || typeof hashB !== 'string' || hashA === hashB ||
              !digest.test(hashA) || !digest.test(hashB)) throw failure();
          bind(deposits,[hashA,hashB]);
        });
      },
      bindChannel(instance) {
        safely(() => {
          if (typeof instance !== 'string' || !contractId.test(instance) || !StrKey.isValidContract(instance)) throw failure();
          bind(channels,[instance]);
        });
      },
      campaignPath:join(root,campaign),
      close() { if (lock.isOpen) lock.close(); },
    });
  } catch {
    if (lock?.isOpen) lock.close();
    throw failure();
  }
}
