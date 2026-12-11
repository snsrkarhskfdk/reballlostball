import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Source contracts only. Do not start a DB, invoke PowerShell or load private receipts.
const read = async (name) => (await readFile(new URL(
  `../../docs/operations/release-control/tools/R07_${name}.ps1`, import.meta.url
), "utf8")).replaceAll("\r\n", "\n");
const [exporter, restore] = await Promise.all([read("backup_export"), read("restore_verify")]);

test("R07 validates private EFS and excludes inherited libpq target overrides", () => {
  for (const code of [exporter, restore]) {
    assert.match(code, /'PGHOSTADDR','PGSERVICE','PGOPTIONS','PGPASSWORD'/);
    assert.match(code, /Get-AuthenticodeSignature -LiteralPath/);
    assert.match(code, /IdentityReference.Value -ne \$sid/);
    assert.match(code, /FileAttributes\]::Encrypted/);
    assert.match(code, /Remove-Item Env:PGPASSWORD/);
    assert.doesNotMatch(code, /ExecutionPolicy Bypass/);
  }
  assert.match(exporter, /Assert-PrivateEfs \$probe[\s\S]*Read-Host -AsSecureString/);
  assert.match(exporter, /default_transaction_read_only=on/);
  assert.match(exporter, /--list \$dump[^\n]+\nif \(\$LASTEXITCODE -ne 0/);
  assert.match(exporter, /efs_recovery = 'NOT_VERIFIED/);
});

test("R07 rejects incomplete evidence and a wrong or active target before restoring", () => {
  assert.match(exporter, /sha256 = \(Get-R07ArchiveHash -Path \$dump\)/);
  assert.match(restore, /Assert-PrivateEfs \$Dump[\s\S]*\(Get-R07ArchiveHash -Path \$Dump\) -ne \$a.sha256[\s\S]*Assert-Counts \$a.exact_counts/);
  assert.match(restore, /show data_directory[\s\S]*Wrong cluster[\s\S]*pg_available_extensions[\s\S]*& \$pgRestore -h 127\.0\.0\.1/);
  assert.match(restore, /Assert-Counts \$restored/);
  assert.doesNotMatch(restore, /--no-privileges|--no-acl|restore_error_sample|\.supabase\.com/);
});

test("R07 cannot pass on restore errors, warnings, failed stop or cleanup", () => {
  assert.match(restore, /\$restoreExit = \$LASTEXITCODE/);
  assert.match(restore, /\$needsReview = -not \$restoreOK -or \$restoreExit -ne 0 -or \$hasDiagnostics/);
  assert.match(restore, /-w stop .*\n\s*if \(\$LASTEXITCODE -ne 0\) \{ throw/);
  assert.match(restore, /if \(\$stopped -and .*\) \{ Remove-Item -Recurse/);
  assert.match(restore, /\$pass = \$checksMatch -and \$deleted -and -not \$needsReview/);
  assert.match(restore, /MANUAL_REVIEW_REQUIRED[\s\S]*if \(-not \$pass\) \{ throw/);
});

test("R07 checks the locked CA before password collection and never downgrades TLS", () => {
  assert.match(exporter, /\[Parameter\(Mandatory = \$true\)\]\[string\]\$SslRootCert/);
  assert.match(exporter, /'PGSSLROOTCERT'[\s\S]*Open a fresh PowerShell/);
  assert.match(exporter, /\$caLock = .*\[IO\.FileShare\]::Read\)\ntry \{\n  \$caFileHash = Get-R07CaFileHash -Path \$SslRootCert\n  \$secure = Read-Host/);
  assert.equal(exporter.match(/Read-Host/g)?.length, 1);
  assert.match(exporter, /\$env:PGSSLMODE = 'verify-full'\n  \$env:PGSSLROOTCERT = \$SslRootCert\n  \$env:PGGSSENCMODE = 'disable'/);
  assert.equal(exporter.match(/\$env:PGSSLMODE\s*=/gi)?.length, 1);
  assert.match(exporter, /finally \{\n  Remove-Item Env:PGPASSWORD.*\n  Remove-Item .*Env:PGSSLROOTCERT.*\n  \$caLock.Dispose\(\)/);
  assert.match(exporter, /tls_ca_file_sha256 = \$caFileHash/);
});
