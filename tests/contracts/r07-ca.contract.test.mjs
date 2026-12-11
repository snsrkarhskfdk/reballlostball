import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Never invoke or dot-source either script. Extract only the offline CA and
// archive digest functions, and verify both against independent Node hashes.
const exporter = fileURLToPath(new URL(
  "../../docs/operations/release-control/tools/R07_backup_export.ps1", import.meta.url
));
const restorer = fileURLToPath(new URL(
  "../../docs/operations/release-control/tools/R07_restore_verify.ps1", import.meta.url
));
const digest = (data) => createHash("sha256").update(data).digest("hex");
const windows = process.platform === "win32";
const executable = windows ? "powershell.exe" : "pwsh";
const available = windows || spawnSync(executable, ["-Version"], { timeout: 5000 }).status === 0;

test("R07 validates synthetic CA bundles before any credential or DB operation", {
  skip: available ? false : "PowerShell is required. This contract runs on the Windows job.",
}, () => {
  const folder = mkdtempSync(join(tmpdir(), "reball-ca-"));
  const code = String.raw`
$ErrorActionPreference = 'Stop'
function Read-OfflineFunction([string]$Source, [string]$FunctionName) {
  $errors = $null
  $tokens = $null
  $scriptAst = [System.Management.Automation.Language.Parser]::ParseFile($Source, [ref]$tokens, [ref]$errors)
  if ($errors.Count) { throw $errors[0] }
  $defs = @($scriptAst.FindAll({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $FunctionName
  }, $false))
  if ($defs.Count -ne 1) { throw "Expected one $FunctionName" }
  return $defs[0].Body.GetScriptBlock()
}
$archive = Join-Path $env:RB_CA_TEST_DIR 'sample.bin'
foreach ($source in @($env:RB_EXPORT_SOURCE, $env:RB_RESTORE_SOURCE)) {
  $hashArchive = Read-OfflineFunction $source 'Get-R07ArchiveHash'
  if ((& $hashArchive -Path $archive) -cne $env:RB_TEST_SHA) { throw 'Unexpected archive digest' }
}
[IO.File]::Delete($archive)
$validator = Read-OfflineFunction $env:RB_EXPORT_SOURCE 'Get-R07CaFileHash'
$file = Join-Path $env:RB_CA_TEST_DIR 'test.pem'
# The legacy CSP returned by RSA.Create() on Windows PowerShell may reject SHA-256.
$key = if ($env:OS -eq 'Windows_NT') {
  [Security.Cryptography.RSACng]::new(2048)
} else { [Security.Cryptography.RSA]::Create(2048) }
try {
  function Make-Pem([bool]$IsCa, [bool]$Expired, [string]$Usage) {
    $req = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
      'CN=synthetic.invalid', $key, [Security.Cryptography.HashAlgorithmName]::SHA256,
      [Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $req.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($IsCa,$false,0,$true))
    $req.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
      [Security.Cryptography.X509Certificates.X509KeyUsageFlags]$Usage,$true))
    $today = [DateTimeOffset]::UtcNow
    $days = if ($Expired) { -1 } else { 1 }
    $crt = $req.CreateSelfSigned($today.AddDays(-2), $today.AddDays($days))
    try {
      return @('-----BEGIN CERTIFICATE-----', [Convert]::ToBase64String($crt.RawData, 'InsertLineBreaks'), '-----END CERTIFICATE-----') -join [Environment]::NewLine
    } finally { $crt.Dispose() }
  }
  $ca = Make-Pem $true $false 'KeyCertSign'
  $other = Make-Pem $true $false 'KeyCertSign'
  $leaf = Make-Pem $false $false 'DigitalSignature'
  $expired = Make-Pem $true $true 'KeyCertSign'
  $badUsage = Make-Pem $true $false 'DigitalSignature'
  $nl = [Environment]::NewLine
  $index = 0
  foreach ($valid in @($ca, ($ca + $nl + $other + $nl))) {
    [IO.File]::WriteAllText($file, $valid, [Text.Encoding]::ASCII)
    $lock = [IO.File]::Open($file, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
      $result = & $validator -Path $file
      [IO.File]::Copy($file, "$file.$index")
      [Console]::WriteLine("CA_$index=$result")
      $index++
    } finally { $lock.Dispose() }
  }
  $badDer = @('-----BEGIN CERTIFICATE-----','AQID','-----END CERTIFICATE-----') -join $nl
  $invalid = @('', 'broken', $badDer, $leaf, $expired, $badUsage, ($ca + $nl + $badDer), ($ca + $nl + 'unexpected'))
  foreach ($bad in $invalid) {
    [IO.File]::WriteAllText($file, $bad, [Text.Encoding]::ASCII)
    $rejected = $false
    try { $null = & $validator -Path $file } catch { $rejected = $true }
    if (-not $rejected) { throw 'Invalid CA input accepted' }
  }
  Remove-Item -LiteralPath $file
  $missing = $false
  try { $null = & $validator -Path $file } catch { $missing = $true }
  if (-not $missing) { throw 'Missing CA accepted' }
  Write-Output 'R07_CA_CHECKS_OK'
} finally { $key.Dispose() }
`;
  try {
    const sample = Buffer.from(Array.from({ length: 16387 }, (_, index) => index & 255));
    writeFileSync(join(folder, "sample.bin"), sample);
    const check = spawnSync(executable, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(code, "utf16le").toString("base64"),
    ], {
      env: {
        ...process.env, RB_EXPORT_SOURCE: exporter, RB_RESTORE_SOURCE: restorer,
        RB_CA_TEST_DIR: folder, RB_TEST_SHA: digest(sample),
      },
      encoding: "utf8", timeout: 45000,
    });
    assert.equal(check.status, 0, check.error?.message || check.stderr);
    for (const index of [0, 1]) {
      const expected = digest(readFileSync(join(folder, "test.pem." + index)));
      assert.ok(check.stdout.split(/\r?\n/).includes("CA_" + index + "=" + expected));
    }
    assert.match(check.stdout, /R07_CA_CHECKS_OK/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
