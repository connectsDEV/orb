param(
    [Parameter(Mandatory)][ValidateSet('Bootstrap', 'Preflight', 'RunDirectory', 'Pipe')][string]$Mode,
    [string]$IdentityDirectory,
    [string]$NodePath,
    [string]$NodeHash,
    [string]$SignerHash,
    [string]$BootstrapHash,
    [string]$SdkPackageHash,
    [string]$SdkLockHash,
    [string]$SourceDirectory
)

$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
Set-StrictMode -Version Latest
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$privateSeed = $null
$runDirectory = $null
$nodeImage = $null
$roles = @('deployer', 'authority', 'sponsorA', 'sponsorB', 'treasury1', 'treasury2', 'treasury3')
$maxRequest = 8388608
$maxXdr = 4194304
$trusted = @($owner.Value, 'S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
$replace = [int][Security.AccessControl.FileSystemRights]'Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership,WriteData,WriteAttributes,WriteExtendedAttributes'
$replace = $replace -bor 0x50000000 # GENERIC_ALL and GENERIC_WRITE

function FullPath([string]$Path) {
    if ($Path -notmatch '^[A-Z]:[\\/]' -or $Path.Substring(2) -match '[\x00-\x1f:<>"|?*]' -or
        $Path -match '(?:^|[\\/])(?:\.{1,2})(?:[\\/]|$)') { throw 'Path not admitted' }
    $full = [IO.Path]::GetFullPath($Path)
    foreach ($part in $full.Substring(3).Split('\')) {
        if ($part -match '[. ]$|^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)') { throw 'Path alias' }
    }
    $full
}

function IsWithin([string]$Parent, [string]$Path) {
    $Path.Equals($Parent, [StringComparison]::OrdinalIgnoreCase) -or
        $Path.StartsWith($Parent.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)
}

function LockAcl($Acl, [bool]$Directory) {
    $Acl.SetOwner($owner)
    $Acl.SetAccessRuleProtection($true, $false)
    $inherit = if ($Directory) { 'ContainerInherit,ObjectInherit' } else { 'None' }
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($owner, 'FullControl', $inherit, 'None', 'Allow')
    $Acl.AddAccessRule($rule)
}

function CheckAcl([string]$Path, [string]$Kind) {
    $attributes = [IO.File]::GetAttributes($Path)
    $file = $Kind -in 'File', 'Executable'
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or
        [bool]($attributes -band [IO.FileAttributes]::Directory) -eq $file) { throw 'Path type' }
    $acl = if ($file) { [IO.File]::GetAccessControl($Path) }
           else { [IO.Directory]::GetAccessControl($Path) }
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    if ($null -eq $raw.DiscretionaryAcl) { throw 'Missing DACL' }
    if ($Kind -in 'Ancestor', 'Executable') {
        if ($raw.Owner.Value -notin $trusted) { throw 'Ancestor owner' }
        foreach ($rule in $raw.DiscretionaryAcl) {
            if ($rule.AceFlags.HasFlag([Security.AccessControl.AceFlags]::InheritOnly)) { continue }
            if ($rule.AceType -eq [Security.AccessControl.AceType]::AccessDenied) { continue }
            if ($rule.AceType -ne [Security.AccessControl.AceType]::AccessAllowed -or
                ($rule.SecurityIdentifier.Value -notin $trusted -and ($rule.AccessMask -band $replace))) { throw 'Ancestor grant' }
        }
        return
    }
    if ($raw.Owner.Value -ne $owner.Value -or $raw.DiscretionaryAcl.Count -ne 1 -or
        ($Kind -ne 'File' -and -not $acl.AreAccessRulesProtected)) { throw 'Private ACL' }
    $rule = $raw.DiscretionaryAcl[0]
    $flags = if ($Kind -eq 'File') { @(0, 16) } else { @(3) }
    if ($rule.AceType -ne [Security.AccessControl.AceType]::AccessAllowed -or $rule.SecurityIdentifier.Value -ne $owner.Value -or
        $rule.AccessMask -ne [int][Security.AccessControl.FileSystemRights]::FullControl -or [int]$rule.AceFlags -notin $flags) { throw 'Private grant' }
}

function NewPrivateDirectory([string]$Path) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    LockAcl $acl $true
    [IO.DirectoryInfo]::new($Path).Create($acl)
    CheckAcl $Path Directory
}

function CheckLocation([string]$Path, [bool]$Create) {
    $full = FullPath $Path
    if (-not (IsWithin $project $full) -or (IsWithin $checkout $full) -or (IsWithin $full $checkout)) { throw 'Location' }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($full))
    if ($drive.DriveType -ne [IO.DriveType]::Fixed -or $drive.DriveFormat -ne 'NTFS') { throw 'Private storage requires local NTFS' }
    $chain = [Collections.Generic.Stack[string]]::new()
    for ($part = $full; $part; $part = [IO.Path]::GetDirectoryName($part)) { $chain.Push($part) }
    foreach ($part in $chain) {
        if (Test-Path -LiteralPath (Join-Path $part '.git')) { throw 'Checkout ancestor' }
        if (-not (IsWithin $bagle $part)) {
            CheckAcl $part Ancestor
        } elseif ($Create -and -not (Test-Path -LiteralPath $part)) {
            NewPrivateDirectory $part
        } else {
            if ($Create -and $part -eq $full) { throw 'Identity directory already exists' }
            CheckAcl $part Directory
        }
    }
    $full
}

function WritePrivate([string]$Path, [byte[]]$Bytes) {
    $acl = [Security.AccessControl.FileSecurity]::new()
    LockAcl $acl $false
    $file = [IO.FileStream]::new($Path, 'CreateNew', 'Write', 'None', 4096, 'WriteThrough', $acl)
    try { $file.Write($Bytes, 0, $Bytes.Length); $file.Flush($true) } finally { $file.Dispose() }
    CheckAcl $Path File
}

function ReadBounded([IO.TextReader]$Reader, [int]$Limit, $Clock = $null) {
    $buffer = [char[]]::new(4096)
    $result = [Text.StringBuilder]::new()
    while ($true) {
        if ($null -eq $Clock) { $count = $Reader.Read($buffer, 0, $buffer.Length) }
        else {
            $read = $Reader.ReadAsync($buffer, 0, $buffer.Length)
            if (-not $read.Wait([int][Math]::Max(0, 20000 - $Clock.ElapsedMilliseconds))) { throw 'Signer read timeout' }
            $count = $read.Result
        }
        if ($count -eq 0) { break }
        if ($result.Length + $count -gt $Limit) { throw 'Private pipe limit' }
        [void]$result.Append($buffer, 0, $count)
    }
    $result.ToString()
}

# The arguments contain only the fixed loader and public locations/pins. Material
# is encrypted at rest and travels solely over anonymous redirected pipes.
$nodeLoader = @'
(async () => {
  const [root, expected, stop] = process.argv.slice(1);
  const { readFileSync } = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const { join } = await import('node:path');
  const bytes = readFileSync(join(root, 'platform', 'testnet', 'signer.mjs'));
  if (bytes.length === 0 || bytes.length > 1048576 || createHash('sha256').update(bytes).digest('hex') !== expected) throw Error();
  const signer = await import('data:text/javascript;base64,' + bytes.toString('base64'));
  await signer.signerChild(root, stop);
})().catch(() => { process.exitCode = 1; });
'@

function StreamHash([IO.Stream]$Stream) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash($Stream)).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function FileHash([string]$Path) {
    $stream = [IO.File]::Open($Path, 'Open', 'Read', 'Read')
    try { StreamHash $stream } finally { $stream.Dispose() }
}

function OpenNode {
    if ($SignerHash -cnotmatch '^[0-9a-f]{64}$' -or $NodeHash -cnotmatch '^[0-9a-f]{64}$') { throw 'Signer bounds' }
    $executable = FullPath $NodePath
    if ([IO.Path]::GetFileName($executable) -ine 'node.exe' -or -not [IO.File]::Exists($executable) -or
        ([IO.File]::GetAttributes($executable) -band [IO.FileAttributes]::ReparsePoint)) { throw 'Node executable' }
    CheckAcl $executable Executable
    for ($part = [IO.Path]::GetDirectoryName($executable); $part; $part = [IO.Path]::GetDirectoryName($part)) {
        CheckAcl $part Ancestor
    }
    $image = [IO.File]::Open($executable, 'Open', 'Read', 'Read')
    try {
        if ((StreamHash $image) -cne $NodeHash) { throw 'Reviewed Node changed' }
        $image
    } catch { $image.Dispose(); throw }
}

function InvokeSigner([string]$InputJson, [int]$ResultLimit, $Generated = $null) {
    if ($InputJson.Length -gt $maxRequest -or $null -eq $nodeImage) { throw 'Signer bounds' }
    $start = [Diagnostics.ProcessStartInfo]::new($nodeImage.Name)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = $utf8
    $start.WorkingDirectory = $env:SystemRoot
    $start.EnvironmentVariables.Clear()
    $start.EnvironmentVariables['SystemRoot'] = $env:SystemRoot
    $source = Join-Path $checkout 'platform\testnet'
    $sdk = Join-Path $checkout 'tools\stellar'
    $stopFile = Join-Path $project 'STOP'
    $nodeArgs = @('--permission', '--no-global-search-paths', '--no-warnings',
        "--allow-fs-read=$source", "--allow-fs-read=$sdk", "--allow-fs-read=$stopFile")
    if ($runDirectory) {
        $nodeArgs += "--allow-fs-read=$(Join-Path $checkout 'platform\offline-dispatch.mjs')"
        $nodeArgs += "--allow-fs-read=$(Join-Path $project 'project.sqlite')"
        foreach ($file in $approvalPaths) { $nodeArgs += "--allow-fs-read=$file" }
    }
    $nodeArgs += @('--input-type=module', '--eval', $nodeLoader, '--', $checkout, $SignerHash, $stopFile)
    # FullPath rejects quotes; the fixed loader has none. No argument ends with a backslash.
    $start.Arguments = ($nodeArgs | ForEach-Object { '"' + $_ + '"' }) -join ' '
    $proc = [Diagnostics.Process]::Start($start)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
        if ($null -ne $privateSeed) {
            # No seed-bearing value is bound to a PowerShell command parameter.
            $packet = $json.DeserializeObject($InputJson)
            $packet['seed'] = [Convert]::ToBase64String($privateSeed)
            $inputBytes = $utf8.GetBytes($json.Serialize($packet))
            [void]$packet.Remove('seed')
        } else { $inputBytes = $utf8.GetBytes($InputJson) }
        try {
            if ($inputBytes.Length -gt $maxRequest) { throw 'Signer request size' }
            $write = $proc.StandardInput.BaseStream.WriteAsync($inputBytes, 0, $inputBytes.Length)
            if (-not $write.Wait(20000)) { $proc.Kill(); throw 'Signer write timeout' }
        } finally { [Array]::Clear($inputBytes, 0, $inputBytes.Length); $proc.StandardInput.Close() }
        $result = ReadBounded $proc.StandardOutput $ResultLimit $clock
        if (-not $proc.WaitForExit(1000) -or $proc.ExitCode -ne 0) { throw 'Confined signer refused' }
        if ($null -ne $Generated) { $Generated.Value = $json.DeserializeObject($result) }
        else { $result }
    } finally {
        if (-not $proc.HasExited) { $proc.Kill() }
        $proc.Dispose()
    }
}

function IdentityEntropy([string]$Role) {
    $utf8.GetBytes("Bagle Testnet W identity v1/$Role")
}

function AssertUnchangedApproval {
    if ((Test-Path -LiteralPath $stop) -or [DateTimeOffset]::UtcNow -ge $deadline) { throw 'Signing no longer authorized' }
    foreach ($file in $approvalPaths) {
        CheckAcl $file File
        if ([IO.FileInfo]::new($file).Length -gt 1048576 -or (FileHash $file) -cne $approvalHashes[$file]) {
            throw 'Signing approval changed'
        }
    }
    if ((Test-Path -LiteralPath $stop) -or [DateTimeOffset]::UtcNow -ge $deadline) { throw 'Signing no longer authorized' }
}

function ReadIdentity([string]$Role, [ref]$Output) {
    $path = Join-Path $IdentityDirectory ($Role + '.dpapi')
    CheckAcl $path File
    $length = [IO.FileInfo]::new($path).Length
    if ($length -lt 1 -or $length -gt 4096) { throw 'Identity ciphertext size' }
    $Output.Value = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($path), (IdentityEntropy $Role), 'CurrentUser')
}

try {
    if ($Mode -ne 'Pipe') {
        $SourceDirectory = $PSScriptRoot
        [Console]::InputEncoding = [Console]::OutputEncoding = $utf8
    }
    $checkout = FullPath ([IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName((FullPath $SourceDirectory))))
    $bagle = Join-Path ([IO.Path]::GetPathRoot((FullPath $env:SystemRoot))) 'Bagle-Orbit-W'
    $project = Join-Path $bagle 'testnet'
    if ($Mode -eq 'Pipe') {
        $command = ReadBounded ([Console]::In) $maxRequest | ConvertFrom-Json
        $IdentityDirectory = CheckLocation $command.directory $false
        if ($command.mode -ceq 'check') { [Console]::Write("private`n"); return }
        if ($command.mode -cnotin 'ready', 'sign') { throw 'Bridge mode' }
        $NodePath = $command.node
        $NodeHash = $command.nodeHash
        $SignerHash = $command.signerHash
        $runDirectory = CheckLocation $command.run $false
        if ($runDirectory -ieq $IdentityDirectory -or [IO.Path]::GetDirectoryName($runDirectory) -ine $project) { throw 'Run directory' }
    }
    if ([IO.Path]::GetDirectoryName((FullPath $IdentityDirectory)) -ine $project) { throw 'Identity directory nesting' }
    if ($Mode -eq 'RunDirectory') {
        [void](CheckLocation $IdentityDirectory $true)
        [Console]::Write("private`n")
        return
    }
    Add-Type -AssemblyName System.Security
    Add-Type -AssemblyName System.Web.Extensions
    $json = [Web.Script.Serialization.JavaScriptSerializer]::new()
    $json.MaxJsonLength = $maxRequest
    $json.RecursionLimit = 32

    if ($Mode -in 'Bootstrap', 'Preflight') {
        if ($BootstrapHash -cnotmatch '^[0-9a-f]{64}$' -or (FileHash $PSCommandPath) -cne $BootstrapHash -or
            $NodeHash -cnotmatch '^[0-9a-f]{64}$' -or $SignerHash -cnotmatch '^[0-9a-f]{64}$' -or
            $SdkPackageHash -cnotmatch '^[0-9a-f]{64}$' -or $SdkLockHash -cnotmatch '^[0-9a-f]{64}$') { throw 'Bootstrap pins' }
        $bootstrap = $json.Serialize(@{mode = 'bootstrap'; packageHash = $SdkPackageHash; lockHash = $SdkLockHash})
        $nodeImage = OpenNode
        $probe = $json.Serialize(@{mode = 'preflight'; packageHash = $SdkPackageHash; lockHash = $SdkLockHash})
        $sentinel = [byte[]]::new(32)
        if ((InvokeSigner $probe 64) -cne ([Convert]::ToBase64String($sentinel) + "`n")) { throw 'Confinement check failed' }
        [void](CheckLocation $project $false)
        $checkPath = Join-Path $project ([Guid]::NewGuid().ToString() + '.probe')
        $entropy = IdentityEntropy 'preflight'
        WritePrivate $checkPath ([Security.Cryptography.ProtectedData]::Protect($sentinel, $entropy, 'CurrentUser'))
        try {
            $decoded = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($checkPath), $entropy, 'CurrentUser')
            if (-not [Collections.StructuralComparisons]::StructuralEqualityComparer.Equals($decoded, $sentinel)) { throw 'Storage check failed' }
        } finally { [IO.File]::Delete($checkPath) }
        if ($Mode -eq 'Preflight') { [Console]::Write("isolated`n"); return }
        $IdentityDirectory = CheckLocation $IdentityDirectory $true
        $decisions = Join-Path $project 'decisions'
        if (-not (Test-Path -LiteralPath $decisions)) { NewPrivateDirectory $decisions }
        else { CheckAcl $decisions Directory }
        $public = [ordered]@{}
        foreach ($role in $roles) {
            $record = $null
            InvokeSigner $bootstrap 512 ([ref]$record)
            if ($record.account -cnotmatch '^G[A-Z2-7]{55}$' -or $record.seed -cnotmatch '^[A-Za-z0-9+/]{43}=$' -or
                $record.account -cin $public.Values) { throw 'Malformed SDK identity' }
            $seed = [Convert]::FromBase64String($record.seed)
            $record.seed = $null
            try {
                $entropy = IdentityEntropy $role
                $cipher = [Security.Cryptography.ProtectedData]::Protect($seed, $entropy, 'CurrentUser')
                $path = Join-Path $IdentityDirectory ($role + '.dpapi')
                WritePrivate $path $cipher
                $roundTrip = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($path), $entropy, 'CurrentUser')
                try {
                    if (-not [Collections.StructuralComparisons]::StructuralEqualityComparer.Equals($roundTrip, $seed)) { throw 'DPAPI round trip' }
                } finally { [Array]::Clear($roundTrip, 0, $roundTrip.Length) }
                $public[$role] = $record.account
            } finally { [Array]::Clear($seed, 0, $seed.Length) }
        }
        $publicJson = ConvertTo-Json -InputObject $public -Compress
        WritePrivate (Join-Path $IdentityDirectory 'public.json') ($utf8.GetBytes($publicJson))
        [Console]::Write($publicJson + "`n")
        return
    }

    # Serialize only public request fields here. InvokeSigner inserts the seed
    # via direct .NET calls after PowerShell command parameter binding.
    $request = $json.DeserializeObject((ConvertTo-Json -InputObject $command.request -Depth 32 -Compress))
    $reviewHash = $request['reviewHash']
    $reviewBytes = $utf8.GetBytes($request['review'])
    $memory = [IO.MemoryStream]::new($reviewBytes)
    try { $actualReview = StreamHash $memory } finally { $memory.Dispose() }
    $review = $json.DeserializeObject($request['review'])
    if ($reviewHash -cnotmatch '^[0-9a-f]{64}$' -or $actualReview -cne $reviewHash -or
        $review['signerHash'] -cne $SignerHash -or $review['executableHash'] -cne $NodeHash -or
        $review['bootstrapHash'] -cne $BootstrapHash -or (FullPath $review['identityDir']) -ine $IdentityDirectory -or
        (FullPath $review['runDir']) -ine $runDirectory) { throw 'Review binding' }

    $decisions = Join-Path $project 'decisions'
    CheckAcl $decisions Directory
    $signerPin = Join-Path $decisions ($reviewHash + '.signer.sha256')
    $ownerPin = Join-Path $decisions ($reviewHash + '.owner.sha256')
    $decisionFile = Join-Path $runDirectory 'decision.json'
    $approvalPaths = @($signerPin, $ownerPin, $decisionFile, (Join-Path $runDirectory 'grant.json'), (Join-Path $runDirectory 'prepared.json'))
    $approvalHashes = @{}
    foreach ($path in $approvalPaths) {
        CheckAcl $path File
        if ([IO.FileInfo]::new($path).Length -gt 1048576) { throw 'Oversize approval' }
        $approvalHashes[$path] = FileHash $path
    }
    if ([IO.FileInfo]::new($signerPin).Length -ne 64 -or [IO.FileInfo]::new($ownerPin).Length -ne 64 -or
        [IO.File]::ReadAllText($signerPin, $utf8) -cne $reviewHash -or
        [IO.File]::ReadAllText($ownerPin, $utf8) -cne $approvalHashes[$decisionFile]) { throw 'Independent decisions required' }
    $decision = $json.DeserializeObject([IO.File]::ReadAllText($decisionFile, $utf8))
    $deadline = [DateTimeOffset]::Parse($decision['expiresAt'], [Globalization.CultureInfo]::InvariantCulture)
    $stop = Join-Path $project 'STOP'
    AssertUnchangedApproval
    $nodeImage = OpenNode

    if ($command.mode -ceq 'ready') {
        $request['mode'] = 'ready'
        if ((InvokeSigner ($json.Serialize($request)) 32) -cne "ready`n") { throw 'Signer not ready' }
        $publicFile = Join-Path $IdentityDirectory 'public.json'
        CheckAcl $publicFile File
        if ([IO.FileInfo]::new($publicFile).Length -gt 2048) { throw 'Public identities size' }
        $public = $json.DeserializeObject([IO.File]::ReadAllText($publicFile, $utf8))
        if ($public.Count -ne $roles.Count) { throw 'Public identities differ' }
        foreach ($role in $roles) {
            if ($public[$role] -cne $review['roles'][$role]) { throw 'Public identity differs' }
            AssertUnchangedApproval
            ReadIdentity $role ([ref]$privateSeed)
            try {
                if ($privateSeed.Length -ne 32) { throw 'Identity length' }
                $request['mode'] = 'identity'
                $request['role'] = $role
                if ((InvokeSigner ($json.Serialize($request)) 32) -cne "identity`n") { throw 'Identity does not match' }
            } finally { [Array]::Clear($privateSeed, 0, $privateSeed.Length); $privateSeed = $null }
        }
        AssertUnchangedApproval
        [Console]::Write("ready`n")
        return
    }

    $role = $command.role
    if ($role -cnotin $roles -or $request['txHash'] -cnotmatch '^[0-9a-f]{64}$' -or
        $request['preparedHash'] -cnotmatch '^[0-9a-f]{64}$' -or $request['claimExpires'] -isnot [long]) { throw 'Claim unavailable' }
    $claimDeadline = [DateTimeOffset]::FromUnixTimeMilliseconds($request['claimExpires'])
    if ($claimDeadline -lt $deadline) { $deadline = $claimDeadline }
    $claim = @{
        mode = 'claim'; review = $request['review']; action = $request['action']; role = $role; grantId = $request['grantId'];
        reviewHash = $reviewHash; txHash = $request['txHash']; preparedHash = $request['preparedHash']; claimExpires = $request['claimExpires']
    }
    if ((InvokeSigner ($json.Serialize($claim)) 32) -cne "claimed`n") { throw 'No live journal claim' }
    # Exclusive, durable and never removed on an ambiguous handoff.
    $signing = Join-Path $project ($request['txHash'] + '.signing')
    $obligation = $json.DeserializeObject($request['action'])['obligation']
    WritePrivate $signing ($utf8.GetBytes($reviewHash + "`n" + $request['preparedHash'] + "`n" + $obligation))
    AssertUnchangedApproval
    ReadIdentity $role ([ref]$privateSeed)
    try {
        if ($privateSeed.Length -ne 32) { throw 'Identity length' }
        $request['mode'] = 'sign'
        $request['role'] = $role
        $answer = InvokeSigner ($json.Serialize($request)) ($maxXdr + 1)
        if ($answer -cnotmatch '\A[A-Za-z0-9+/]+={0,2}\n\z') { throw 'Signer response' }
        [Console]::Write($answer)
    } finally { [Array]::Clear($privateSeed, 0, $privateSeed.Length); $privateSeed = $null }
} catch {
    [Console]::Error.WriteLine('Private Testnet identities unavailable or refused.')
    exit 1
} finally {
    if ($null -ne $nodeImage) { $nodeImage.Dispose() }
}
