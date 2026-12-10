<#
R07 step A: read-only export of the production DB into an encrypted private folder. No Docker.

Run this yourself in your own PowerShell window (not through an agent):
  powershell -ExecutionPolicy Bypass -File .\R07_backup_export.ps1 -PgBin "C:\Tools\pgsql\bin"

- The only prompt is the production DB password. Input is hidden, and the value goes
  to pg_dump as PGPASSWORD for this process only and is cleared at the end. It is never
  printed, saved or logged.
- Output goes to an NTFS folder on C: with Windows EFS encryption and a current-user-only
  ACL, never to D: (exFAT). Plaintext never sits unencrypted on disk.
- The receipt holds only non-secret facts (versions, sizes, sha256, per-table row
  counts). Customer data never leaves the encrypted folder.
#>
param(
  [Parameter(Mandatory = $true)][string]$PgBin,
  [string]$OutDir = (Join-Path $env:USERPROFILE 'REBALL_R07_BACKUP')
)
$ErrorActionPreference = 'Stop'
$DbHost = 'aws-1-ap-northeast-1.pooler.supabase.com'   # session pooler (IPv4), port 5432
$DbUser = 'postgres.qbftalhhyfcndanrcwpy'               # production project ref, not a secret
$pgDump = Join-Path $PgBin 'pg_dump.exe'
$psql = Join-Path $PgBin 'psql.exe'

# 1. Tools: PostgreSQL 17 client (server is 17.6) with a valid publisher signature.
foreach ($exe in $pgDump, $psql) {
  if (-not (Test-Path $exe)) { throw "Not found: $exe" }
  $sig = Get-AuthenticodeSignature $exe
  if ($sig.Status -ne 'Valid') { throw "$exe signature: $($sig.Status)" }
}
$ver = & $pgDump --version
if ($ver -notmatch ' 17\.(\d+)') { throw "pg_dump 17.x required, found: $ver" }

# 2. Private folder: NTFS only, current user only, EFS-encrypted.
$qualifier = Split-Path $OutDir -Qualifier
if ([IO.DriveInfo]::new($qualifier).DriveFormat -ne 'NTFS') { throw "$qualifier is not NTFS; refusing to store customer data there" }
New-Item -ItemType Directory -Force $OutDir | Out-Null
icacls $OutDir /inheritance:r /grant:r "$($env:USERDOMAIN)\$($env:USERNAME):(OI)(CI)F" | Out-Null
cipher /e /s:"$OutDir" | Out-Null
if (-not ((Get-Item $OutDir).Attributes -band [IO.FileAttributes]::Encrypted)) { throw 'EFS encryption could not be enabled on the folder' }

$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$dump = Join-Path $OutDir "reball_prod_$stamp.dump"
$receipt = Join-Path $OutDir "reball_prod_$stamp.receipt.json"

# 3. Password: hidden input, process-scoped only.
$secure = Read-Host -AsSecureString '운영 DB 비밀번호 (입력 내용은 화면에 표시되지 않습니다)'
$env:PGPASSWORD = [Net.NetworkCredential]::new('', $secure).Password
$env:PGSSLMODE = 'require'
try {
  $started = (Get-Date).ToUniversalTime().ToString('o')
  # Row counts at export time (aggregates only), for the restore check in step B.
  $exactSql = "select json_object_agg(t, n) from (select 'public.orders' t, count(*) n from public.orders union all select 'public.payments', count(*) from public.payments union all select 'public.profiles', count(*) from public.profiles union all select 'auth.users', count(*) from auth.users union all select 'public.product_variants', count(*) from public.product_variants) s"
  $serverVersion = & $psql -h $DbHost -p 5432 -U $DbUser -d postgres -X -A -t -w -c 'show server_version'
  if ($LASTEXITCODE -ne 0) { throw 'Connection failed (check the password; nothing was exported)' }
  $exact = & $psql -h $DbHost -p 5432 -U $DbUser -d postgres -X -A -t -w -c $exactSql
  # pg_dump reads in one read-only, repeatable-read snapshot. Custom format, whole database.
  & $pgDump -h $DbHost -p 5432 -U $DbUser -d postgres -w --format=custom --compress=6 --file="$dump"
  if ($LASTEXITCODE -ne 0) { throw "pg_dump failed (exit $LASTEXITCODE); delete any partial file in $OutDir" }
  $finished = (Get-Date).ToUniversalTime().ToString('o')
} finally {
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
  $secure.Dispose()
}

if (-not ((Get-Item $dump).Attributes -band [IO.FileAttributes]::Encrypted)) { throw 'Dump file is not EFS-encrypted' }
$entries = (& (Join-Path $PgBin 'pg_restore.exe') --list "$dump" | Select-String -Pattern ' TABLE DATA ').Count
[ordered]@{
  step = 'R07-A export'
  started_utc = $started; finished_utc = $finished
  server_version = "$serverVersion".Trim(); pg_dump = "$ver".Trim()
  file = (Split-Path $dump -Leaf); bytes = (Get-Item $dump).Length
  sha256 = (Get-FileHash $dump -Algorithm SHA256).Hash.ToLower()
  table_data_entries = $entries
  exact_counts = ("$exact".Trim() | ConvertFrom-Json)
  storage = 'C: NTFS, EFS-encrypted folder, current-user-only ACL'
  production_changed = $false
} | ConvertTo-Json -Depth 4 | Set-Content -Encoding UTF8 $receipt
Write-Host "완료: $dump"
Write-Host "영수증(비밀 없음): $receipt"
