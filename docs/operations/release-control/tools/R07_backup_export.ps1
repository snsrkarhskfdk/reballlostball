<#
R07 step A: read-only export of the production DB into an encrypted private folder. No Docker.

Run this yourself in your own PowerShell window (not through an agent):
  powershell -NoProfile -File .\R07_backup_export.ps1 -PgBin "C:\Tools\pgsql\bin" -SslRootCert "C:\Private\supabase-ca.crt"
  Use the CA downloaded from the authenticated Supabase database settings. No TLS fallback.

- The only prompt is the production DB password. Input is hidden, and the value goes
  to psql and pg_dump via a temporary process environment variable and is cleared at the end. It is never
  printed, saved or logged.
- Output goes to an NTFS folder on C: with Windows EFS encryption and a current-user-only
  ACL, never to D: (exFAT). EFS recovery and host protections must be verified separately.
- The receipt holds only non-secret facts (versions, sizes, sha256, per-table row
  counts). Customer data never leaves the encrypted folder.
#>
param(
  [Parameter(Mandatory = $true)][string]$PgBin,
  [Parameter(Mandatory = $true)][string]$SslRootCert,
  [string]$OutDir = (Join-Path $env:USERPROFILE 'REBALL_R07_BACKUP')
)
$ErrorActionPreference = 'Stop'
$DbHost = 'aws-1-ap-northeast-1.pooler.supabase.com'   # session pooler (IPv4), port 5432
$DbUser = 'postgres.qbftalhhyfcndanrcwpy'               # production project ref, not a secret
$pgDump = Join-Path $PgBin 'pg_dump.exe'
$psql = Join-Path $PgBin 'psql.exe'

# Run in a fresh, dedicated console. Do not accept libpq target overrides or inherited credentials.
foreach ($name in 'PGHOSTADDR','PGSERVICE','PGOPTIONS','PGPASSWORD','PGSSLMODE','PGGSSENCMODE','PGSSLROOTCERT') {
  if (Test-Path "Env:$name") { throw "Open a fresh PowerShell without $name" }
}
# Offline syntax, validity and CA purpose checks only. The authenticated source
# establishes provenance. libpq verify-full checks the server chain and hostname.
function Get-R07CaFileHash {
  param([Parameter(Mandatory = $true)][string]$Path)
  $bytes = [IO.File]::ReadAllBytes($Path)
  $pem = [Text.Encoding]::ASCII.GetString($bytes)
  $pattern = '(?m)^-----BEGIN CERTIFICATE-----[ \t]*\r?\n([a-zA-Z0-9+/=\r\n \t]+)\r?\n-----END CERTIFICATE-----[ \t]*\r?$'
  $blocks = [regex]::Matches($pem, $pattern)
  if ($blocks.Count -eq 0 -or -not [string]::IsNullOrWhiteSpace([regex]::Replace($pem, $pattern, ''))) {
    throw 'Expected a PEM file containing only CA certificates'
  }
  $now = [DateTime]::UtcNow
  foreach ($block in $blocks) {
    $der = [Convert]::FromBase64String($block.Groups[1].Value)
    if ([Security.Cryptography.X509Certificates.X509Certificate2]::GetCertContentType($der) -ne
        [Security.Cryptography.X509Certificates.X509ContentType]::Cert) { throw 'Expected an X.509 certificate' }
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($der)
    try {
      $constraints = $cert.Extensions['2.5.29.19']
      $usage = $cert.Extensions['2.5.29.15']
      if ($cert.RawData.Length -ne $der.Length -or -not $constraints.CertificateAuthority -or
          ($usage -and -not ($usage.KeyUsages -band [Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign)) -or
          $cert.NotBefore.ToUniversalTime() -gt $now -or $cert.NotAfter.ToUniversalTime() -lt $now) {
        throw 'Each certificate must be a currently valid signing CA'
      }
    } finally { $cert.Dispose() }
  }
  # Record the exact bytes parsed above, including the original line endings.
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    return [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
  } finally { $sha.Dispose() }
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
$pgRestore = Join-Path $PgBin 'pg_restore.exe'
$tools = @($psql, $pgRestore, $pgDump)
foreach ($exe in $tools) {
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Not found: $exe" }
  if ((Get-AuthenticodeSignature -LiteralPath $exe).Status -ne 'Valid') { throw "Invalid signature: $exe" }
  $version = & $exe --version
  if ($LASTEXITCODE -ne 0 -or $version -notmatch ' 17\.\d+') { throw "PostgreSQL 17.x required: $exe" }
}
$ver = $version

# Never alter permissions or encryption of a pre-existing directory.
if ($OutDir -notmatch '^[A-Za-z]:[\\/]') { throw 'Use an absolute local NTFS backup directory' }
$OutDir = [IO.Path]::GetFullPath($OutDir)
$drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($OutDir))
if ($drive.DriveFormat -ne 'NTFS' -or $drive.DriveType -ne 'Fixed') { throw 'Local fixed NTFS storage required' }
if (-not (Test-Path -LiteralPath $OutDir)) {
  New-Item -ItemType Directory -Path $OutDir | Out-Null
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  & "$env:SystemRoot\System32\icacls.exe" $OutDir /inheritance:r /grant:r "*${sid}:(OI)(CI)F" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Private folder ACL setup failed' }
  & "$env:SystemRoot\System32\cipher.exe" /e $OutDir | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'EFS setup failed' }
}
Assert-PrivateEfs $OutDir
# A fresh file must inherit both EFS and the private ACL before collecting any credential.
$probe = Join-Path $OutDir ("efs_" + [guid]::NewGuid().ToString('n'))
try {
  [IO.File]::WriteAllText($probe, 'R07')
  Assert-PrivateEfs $probe
  if ([IO.File]::ReadAllText($probe) -ne 'R07') { throw 'EFS round trip failed' }
} finally {
  if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe -Force }
}

$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$dump = Join-Path $OutDir "reball_prod_$stamp.dump"
$receipt = Join-Path $OutDir "reball_prod_$stamp.receipt.json"

if ((Test-Path -LiteralPath $dump) -or (Test-Path -LiteralPath $receipt)) { throw 'Backup name collision' }
# Never fall back to visible input or an inherited password file.
if ($SslRootCert -notmatch '^[A-Za-z]:[\\/]') { throw 'Use an absolute local CA certificate path' }
$SslRootCert = [IO.Path]::GetFullPath($SslRootCert)
$caDrive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($SslRootCert))
if ($caDrive.DriveType -ne 'Fixed') { throw 'Local fixed disk CA certificate required' }
$ca = Get-Item -LiteralPath $SslRootCert -Force
if ($ca.PSIsContainer -or ($ca.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $ca.Length -eq 0) { throw 'Valid local CA certificate file required' }
# Hold the CA file open without write/delete sharing until both clients finish.
$secure = $null
$caLock = [IO.File]::Open($SslRootCert, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try {
  $caFileHash = Get-R07CaFileHash -Path $SslRootCert
  $secure = Read-Host -AsSecureString '운영 DB 비밀번호 (입력 내용은 화면에 표시되지 않습니다)'
  if (-not $secure -or $secure.Length -eq 0) { throw 'Password required' }
  $env:PGSSLMODE = 'verify-full'
  $env:PGSSLROOTCERT = $SslRootCert
  $env:PGGSSENCMODE = 'disable'
  $env:PGOPTIONS = '-c default_transaction_read_only=on'
  $env:PGPASSWORD = [Net.NetworkCredential]::new('', $secure).Password
  $started = (Get-Date).ToUniversalTime().ToString('o')
  # Row counts at export time (aggregates only), for the restore check in step B.
  $exactSql = "select json_object_agg(t, n) from (select 'public.orders' t, count(*) n from public.orders union all select 'public.payments', count(*) from public.payments union all select 'public.profiles', count(*) from public.profiles union all select 'auth.users', count(*) from auth.users union all select 'public.product_variants', count(*) from public.product_variants) s"
  $serverVersion = & $psql -h $DbHost -p 5432 -U $DbUser -d postgres -X -A -t -w -v ON_ERROR_STOP=1 -c 'show server_version'
  if ($LASTEXITCODE -ne 0) { throw 'Connection failed (check the password; nothing was exported)' }
  $exact = & $psql -h $DbHost -p 5432 -U $DbUser -d postgres -X -A -t -w -v ON_ERROR_STOP=1 -c $exactSql
  if ($LASTEXITCODE -ne 0 -or -not $exact) { throw 'Source counts failed' }
  $counts = $exact | ConvertFrom-Json
  # pg_dump reads in one read-only, repeatable-read snapshot. Custom format, whole database.
  & $pgDump -h $DbHost -p 5432 -U $DbUser -d postgres -w --format=custom --compress=6 --file="$dump"
  if ($LASTEXITCODE -ne 0) { throw "pg_dump failed (exit $LASTEXITCODE); delete any partial file in $OutDir" }
  $finished = (Get-Date).ToUniversalTime().ToString('o')
} finally {
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
  Remove-Item Env:PGSSLMODE, Env:PGGSSENCMODE, Env:PGOPTIONS, Env:PGSSLROOTCERT -ErrorAction SilentlyContinue
  $caLock.Dispose()
  if ($secure) { $secure.Dispose() }
}

Assert-PrivateEfs $dump
$entries = @(& $pgRestore --list $dump | Select-String -Pattern ' TABLE DATA ').Count
if ($LASTEXITCODE -ne 0 -or $entries -lt 5) { throw 'Archive TOC verification failed' }
[ordered]@{
  step = 'R07-A export'
  started_utc = $started; finished_utc = $finished
  server_version = "$serverVersion".Trim(); pg_dump = "$ver".Trim()
  file = (Split-Path $dump -Leaf); bytes = (Get-Item $dump).Length
  sha256 = (Get-R07ArchiveHash -Path $dump)
  table_data_entries = $entries
  exact_counts = $counts
  count_scope = 'Before dump, separate snapshot. Investigate concurrent changes on mismatch.'
  efs_recovery = 'NOT_VERIFIED: same-user access only. Verify independent key recovery separately.'
  storage = 'Local NTFS, EFS-encrypted folder, current-user-only ACL'
  tls_client_mode = 'verify-full'
  tls_ca_file_sha256 = $caFileHash
  production_changed = $false
} | ConvertTo-Json -Depth 4 | Set-Content -Encoding UTF8 -LiteralPath $receipt
Assert-PrivateEfs $receipt
Write-Host "완료: $dump"
Write-Host "영수증(비밀 없음): $receipt"
