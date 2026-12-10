<#
R07 step B: isolated restore check on this PC. No Docker, no production connection, no DB password.

  powershell -ExecutionPolicy Bypass -File .\R07_restore_verify.ps1 -PgBin "C:\Tools\pgsql\bin" -Dump "<dump path from step A>"

A throwaway PostgreSQL cluster is created inside the same EFS-encrypted folder,
listening on 127.0.0.1:55432 only, with a random one-time password. The dump is restored
and row counts are compared with the step A receipt. The cluster is then stopped and
deleted. pg_cron, pg_net and supabase_vault do not exist locally, so scheduled jobs and
outbound HTTP cannot run. Their objects fail to restore, and the receipt reports that
instead of hiding it.
#>
param(
  [Parameter(Mandatory = $true)][string]$PgBin,
  [Parameter(Mandatory = $true)][string]$Dump
)
$ErrorActionPreference = 'Stop'
$dir = Split-Path $Dump -Parent
$receiptA = $Dump -replace '\.dump$', '.receipt.json'
$a = Get-Content $receiptA -Raw | ConvertFrom-Json
if ((Get-FileHash $Dump -Algorithm SHA256).Hash.ToLower() -ne $a.sha256) { throw 'Dump sha256 does not match the step A receipt' }
if (-not ((Get-Item $dir).Attributes -band [IO.FileAttributes]::Encrypted)) { throw 'Folder is not EFS-encrypted' }

$id = [guid]::NewGuid().ToString('n').Substring(0, 8)
$data = Join-Path $dir "restore_$id"
$pwFile = Join-Path $dir "restore_$id.pw"
$port = 55432
$rnd = New-Object byte[] 24
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($rnd)   # works on Windows PowerShell 5.1
$env:PGPASSWORD = [Convert]::ToBase64String($rnd)
[IO.File]::WriteAllText($pwFile, $env:PGPASSWORD)
$psql = Join-Path $PgBin 'psql.exe'
$c = @('-h', '127.0.0.1', '-p', "$port", '-U', 'postgres', '-X', '-A', '-t', '-w')
try {
  & (Join-Path $PgBin 'initdb.exe') -D $data -U postgres --auth=scram-sha-256 --pwfile=$pwFile --encoding=UTF8 --no-locale | Out-Null
  Remove-Item $pwFile
  & (Join-Path $PgBin 'pg_ctl.exe') -D $data -l (Join-Path $dir "restore_$id.log") -o "-p $port -c listen_addresses=127.0.0.1 -c shared_buffers=32MB" -w start | Out-Null
  # Roles that Supabase grants and policies reference (NOLOGIN, no password).
  $roles = 'anon,authenticated,service_role,authenticator,supabase_admin,supabase_auth_admin,supabase_storage_admin,dashboard_user,pgbouncer,supabase_realtime_admin,supabase_replication_admin,supabase_read_only_user'
  & $psql @c -d postgres -c "do `$`$ declare r text; begin foreach r in array string_to_array('$roles', ',') loop if not exists (select 1 from pg_roles where rolname = r) then execute format('create role %I nologin', r); end if; end loop; end `$`$;" | Out-Null
  & $psql @c -d postgres -c 'create database restore_check' | Out-Null
  $errLog = Join-Path $dir "restore_$id.errors.log"
  # Windows PowerShell 5.1 turns redirected stderr into a terminating error under 'Stop'.
  $ErrorActionPreference = 'Continue'
  & (Join-Path $PgBin 'pg_restore.exe') -h 127.0.0.1 -p $port -U postgres -w -d restore_check --no-owner --no-privileges $Dump 2> $errLog
  $ErrorActionPreference = 'Stop'
  $errorLines = @(Select-String -Path $errLog -Pattern 'error:' | ForEach-Object { $_.Line.Substring(0, [Math]::Min(160, $_.Line.Length)) })

  $exactSql = "select json_object_agg(t, n) from (select 'public.orders' t, count(*) n from public.orders union all select 'public.payments', count(*) from public.payments union all select 'public.profiles', count(*) from public.profiles union all select 'auth.users', count(*) from auth.users union all select 'public.product_variants', count(*) from public.product_variants) s"
  $restored = (& $psql @c -d restore_check -c $exactSql) | ConvertFrom-Json
  $mismatch = @($a.exact_counts.PSObject.Properties | Where-Object { $restored.($_.Name) -ne $_.Value } | ForEach-Object { "$($_.Name): export $($_.Value) / restore $($restored.($_.Name))" })
  # The P0-fixed cancellation function must come back byte-identical (prod def md5 on 2026-12-09).
  $fnMd5 = (& $psql @c -d restore_check -c "select md5(pg_get_functiondef('public.claim_payment_cancellation_v1(text,uuid,text,text,text,text,text)'::regprocedure))").Trim()
  $pass = ($mismatch.Count -eq 0) -and ($fnMd5 -eq 'f6cbbc98d7491f8000a1e80858f13617')
} finally {
  $ErrorActionPreference = 'Continue'
  if (Test-Path $data) { & (Join-Path $PgBin 'pg_ctl.exe') -D $data -m fast -w stop 2>$null | Out-Null; Remove-Item -Recurse -Force $data }
  if (Test-Path $pwFile) { Remove-Item $pwFile }
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}
[ordered]@{
  step = 'R07-B isolated restore'
  dump_sha256 = $a.sha256
  restored_counts = $restored
  count_mismatches = $mismatch
  cancel_fn_def_md5 = $fnMd5
  restore_error_lines = $errorLines.Count
  restore_error_sample = $errorLines | Select-Object -First 15
  cluster_deleted = -not (Test-Path $data)
  verdict = $(if ($pass) { 'PASS_COUNTS_AND_P0_FUNCTION' } else { 'FAIL' })
} | ConvertTo-Json -Depth 4 | Set-Content -Encoding UTF8 ($Dump -replace '\.dump$', ".restore_$id.json")
Write-Host "판정: $(if ($pass) { 'PASS' } else { 'FAIL' })  — 결과: $($Dump -replace '\.dump$', ".restore_$id.json")"
