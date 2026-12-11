<#
R07 step B: isolated restore check on this PC. No Docker, no production connection, no DB password.

  powershell -NoProfile -File .\R07_restore_verify.ps1 -PgBin "C:\Tools\pgsql\bin" -Dump "<dump path from step A>"

A throwaway PostgreSQL cluster is created inside the same EFS-encrypted folder,
listening on 127.0.0.1:55432 only, with a random one-time password. The dump is restored
and row counts are compared with the step A receipt. The cluster is then stopped and
deleted after confirmed shutdown. Use only a trusted local dump on a network-isolated
Windows host. This script checks selected unavailable extensions, not network isolation.
Any pg_restore error or diagnostics require local review. Never upload logs.
#>
param(
  [Parameter(Mandatory = $true)][string]$PgBin,
  [Parameter(Mandatory = $true)][string]$Dump
)
$ErrorActionPreference = 'Stop'
# Run in a fresh, dedicated console. Do not accept libpq target overrides or inherited credentials.
foreach ($name in 'PGHOSTADDR','PGSERVICE','PGOPTIONS','PGPASSWORD','PGSSLMODE','PGGSSENCMODE') {
  if (Test-Path "Env:$name") { throw "Open a fresh PowerShell without $name" }
}
# Keep both standalone R07 scripts usable without the Get-FileHash module.
# Stream archives so the dump size never determines memory use.
function Get-R07ArchiveHash {
  param([Parameter(Mandatory = $true)][string]$Path)
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $stream = [IO.File]::OpenRead($Path)
    try {
      return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
    } finally { $stream.Dispose() }
  } finally { $sha.Dispose() }
}

function Assert-PrivateEfs([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      -not ($item.Attributes -band [IO.FileAttributes]::Encrypted)) { throw 'Expected a local EFS item without redirection' }
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $acl = Get-Acl -LiteralPath $Path
  $allow = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Allow' })
  if ($allow.Count -eq 0 -or @($allow | Where-Object { $_.IdentityReference.Value -ne $sid }).Count -gt 0) {
    throw 'Expected current-user-only access'
  }
}
if ($Dump -notmatch '^[A-Za-z]:[\\/].+\.dump$') { throw 'Use an absolute local .dump path' }
$Dump = [IO.Path]::GetFullPath($Dump)
$drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Dump))
if ($drive.DriveFormat -ne 'NTFS' -or $drive.DriveType -ne 'Fixed') { throw 'Local fixed NTFS storage required' }
$dir = Split-Path $Dump -Parent
$receiptA = [IO.Path]::ChangeExtension($Dump, '.receipt.json')
Assert-PrivateEfs $dir
Assert-PrivateEfs $Dump
Assert-PrivateEfs $receiptA
$a = Get-Content -LiteralPath $receiptA -Raw | ConvertFrom-Json
if ($a.step -ne 'R07-A export' -or $a.sha256 -notmatch '^[a-f0-9]{64}$' -or
    (Get-R07ArchiveHash -Path $Dump) -ne $a.sha256) { throw 'Step A receipt or hash invalid' }
$tables = @('public.orders','public.payments','public.profiles','auth.users','public.product_variants')
function Assert-Counts($Counts) {
  foreach ($t in $tables) {
    $value = $Counts.$t
    if (($value -isnot [int] -and $value -isnot [long]) -or $value -lt 0) { throw 'Invalid or missing aggregate count' }
  }
}
Assert-Counts $a.exact_counts
$psql = Join-Path $PgBin 'psql.exe'
$pgRestore = Join-Path $PgBin 'pg_restore.exe'
$pgCtl = Join-Path $PgBin 'pg_ctl.exe'
$init = Join-Path $PgBin 'initdb.exe'
$tools = @($psql, $pgRestore, $pgCtl, $init)
foreach ($exe in $tools) {
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Not found: $exe" }
  if ((Get-AuthenticodeSignature -LiteralPath $exe).Status -ne 'Valid') { throw "Invalid signature: $exe" }
  $version = & $exe --version
  if ($LASTEXITCODE -ne 0 -or $version -notmatch ' 17\.\d+') { throw "PostgreSQL 17.x required: $exe" }
}
$id = [guid]::NewGuid().ToString('n').Substring(0, 8)
$data = Join-Path $dir "restore_$id"
$pwFile = Join-Path $dir "restore_$id.pw"
$port = 55432
$c = @('-h', '127.0.0.1', '-p', "$port", '-U', 'postgres', '-X', '-A', '-t', '-w', '-v', 'ON_ERROR_STOP=1')
$attemptedStart = $false
$stopped = $false
$errLog = Join-Path $dir "restore_$id.errors.log"
$log = Join-Path $dir "restore_$id.log"
if ((Test-Path -LiteralPath $data) -or (Test-Path -LiteralPath $pwFile)) { throw 'Restore name collision' }
try {
  $rnd = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($rnd)
  [IO.File]::WriteAllText($pwFile, 'R07')
  Assert-PrivateEfs $pwFile
  [IO.File]::WriteAllText($pwFile, [Convert]::ToBase64String($rnd))
  & $init -D $data -U postgres --auth=scram-sha-256 --pwfile=$pwFile --encoding=UTF8 --no-locale | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'initdb failed' }
  Remove-Item -LiteralPath $pwFile -Force
  Assert-PrivateEfs $data
  $attemptedStart = $true
  & $pgCtl -D $data -l $log -o "-p $port -c listen_addresses=127.0.0.1 -c shared_buffers=32MB" -w start | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Local start failed' }
  Assert-PrivateEfs $log
  $env:PGPASSWORD = [Convert]::ToBase64String($rnd)
  $actual = & $psql @c -d postgres -c 'show data_directory'
  if ($LASTEXITCODE -ne 0 -or [IO.Path]::GetFullPath("$actual") -ne $data) { throw 'Wrong cluster' }
  $unsafe = & $psql @c -d postgres -c "select count(*) from pg_available_extensions where name in ('pg_cron','pg_net','supabase_vault')"
  if ($LASTEXITCODE -ne 0 -or "$unsafe" -ne '0') { throw 'Require inert vanilla PostgreSQL' }
  # Roles that Supabase grants and policies reference (NOLOGIN, no password).
  $roles = 'anon,authenticated,service_role,authenticator,supabase_admin,supabase_auth_admin,supabase_storage_admin,dashboard_user,pgbouncer,supabase_realtime_admin,supabase_replication_admin,supabase_read_only_user'
  & $psql @c -d postgres -c "do `$`$ declare r text; begin foreach r in array string_to_array('$roles', ',') loop if not exists (select 1 from pg_roles where rolname = r) then execute format('create role %I nologin', r); end if; end loop; end `$`$;" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Local role setup failed' }
  & $psql @c -d postgres -c 'create database restore_check' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Local database setup failed' }
  # Keep diagnostics encrypted and local. Never copy their contents to the receipt.
  [IO.File]::WriteAllText($errLog, '')
  Assert-PrivateEfs $errLog
  try {
    $ErrorActionPreference = 'Continue'
    & $pgRestore -h 127.0.0.1 -p $port -U postgres -w -d restore_check --no-owner $Dump 2> $errLog | Out-Null
    $restoreOK = $?
    $restoreExit = $LASTEXITCODE
  } finally { $ErrorActionPreference = 'Stop' }
  Assert-PrivateEfs $errLog
  $hasDiagnostics = [bool](Select-String -LiteralPath $errLog -Pattern '\S' -Quiet)
  $needsReview = -not $restoreOK -or $restoreExit -ne 0 -or $hasDiagnostics

  $exactSql = "select json_object_agg(t, n) from (select 'public.orders' t, count(*) n from public.orders union all select 'public.payments', count(*) from public.payments union all select 'public.profiles', count(*) from public.profiles union all select 'auth.users', count(*) from auth.users union all select 'public.product_variants', count(*) from public.product_variants) s"
  $rawCounts = & $psql @c -d restore_check -c $exactSql
  if ($LASTEXITCODE -ne 0) { throw 'Restore counts unavailable. Review local diagnostics' }
  $restored = $rawCounts | ConvertFrom-Json
  Assert-Counts $restored
  $mismatch = @($tables | Where-Object { $restored.$_ -ne $a.exact_counts.$_ })
  $fnMd5 = & $psql @c -d restore_check -c "select md5(pg_get_functiondef('public.claim_payment_cancellation_v1(text,uuid,text,text,text,text,text)'::regprocedure))"
  if ($LASTEXITCODE -ne 0 -or "$fnMd5" -notmatch '^[0-9a-f]{32}$') { throw 'Function check failed. Review local diagnostics' }
  $checksMatch = ($mismatch.Count -eq 0) -and ($fnMd5 -eq 'f6cbbc98d7491f8000a1e80858f13617')
} finally {
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
  if ($rnd) { [Array]::Clear($rnd, 0, $rnd.Length) }
  if (Test-Path -LiteralPath $pwFile) { Remove-Item -LiteralPath $pwFile -Force }
  if ($attemptedStart) {
    & $pgCtl -D $data -m fast -w stop | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Stop not confirmed. Keep encrypted cluster for local review' }
    $stopped = $true
  }
  if ($stopped -and (Test-Path -LiteralPath $data)) { Remove-Item -Recurse -Force -LiteralPath $data }
}
$deleted = $stopped -and -not (Test-Path -LiteralPath $data)
$pass = $checksMatch -and $deleted -and -not $needsReview
$verdict = if ($needsReview) { 'MANUAL_REVIEW_REQUIRED' } elseif ($pass) { 'PASS_COUNTS_AND_P0_FUNCTION_ONLY' } else { 'FAIL' }
$receiptB = [IO.Path]::ChangeExtension($Dump, ".restore_$id.json")
[ordered]@{
  step = 'R07-B isolated restore'
  dump_sha256 = $a.sha256
  restored_counts = $restored
  count_mismatches = $mismatch
  cancel_fn_def_md5 = $fnMd5
  restore_exit_code = $restoreExit
  diagnostics_present = $hasDiagnostics
  counts_and_function_match = $checksMatch
  not_verified = @('ownership','effective privileges','Supabase extensions','Storage files','independent EFS recovery')
  cluster_deleted = $deleted
  verdict = $verdict
} | ConvertTo-Json -Depth 4 | Set-Content -Encoding UTF8 -LiteralPath $receiptB
Assert-PrivateEfs $receiptB
Write-Host "판정: $verdict  — 결과: $receiptB"
if (-not $pass) { throw 'Restore evidence incomplete. Review encrypted local diagnostics before proceeding' }
