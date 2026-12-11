import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Never invoke or dot-source the export script. Parse it and run just the
// offline CA validator against ephemeral, self-signed test certificates.
const exporter = fileURLToPath(new URL(
  "../../docs/operations/release-control/tools/R07_backup_export.ps1", import.meta.url
));
const windows = process.platform === "win32";
const executable = windows ? "powershell.exe" : "pwsh";
const available = windows || spawnSync(executable, ["-Version"], { timeout: 5000 }).status === 0;

test("R07 validates synthetic CA bundles before any credential or DB operation", {
  skip: available ? false : "PowerShell is required. This contract runs on the Windows job.",
}, () => {
  const folder = mkdtempSync(join(tmpdir(), "reball-ca-"));
  const code = String.raw`
$ErrorActionPreference = 'Stop'
$errors = $null
$tokens = $null
$scriptAst = [System.Management.Automation.Language.Parser]::ParseFile($env:RB_EXPORT_SOURCE, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw $errors[0] }
$defs = @($scriptAst.FindAll({
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-R07CaFileHash'
}, $false))
if ($defs.Count -ne 1) { throw 'Expected exactly one offline CA validator' }
$validator = $defs[0].Body.GetScriptBlock()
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
  foreach ($valid in @($ca, ($ca + $nl + $other + $nl))) {
    [IO.File]::WriteAllText($file, $valid, [Text.Encoding]::ASCII)
    $lock = [IO.File]::Open($file, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
      $expected = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
      if ((& $validator -Path $file) -cne $expected) { throw 'Unexpected CA digest' }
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
    const check = spawnSync(executable, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(code, "utf16le").toString("base64"),
    ], {
      env: { ...process.env, RB_EXPORT_SOURCE: exporter, RB_CA_TEST_DIR: folder },
      encoding: "utf8", timeout: 45000,
    });
    assert.equal(check.status, 0, check.error?.message || check.stderr);
    assert.match(check.stdout, /R07_CA_CHECKS_OK/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
