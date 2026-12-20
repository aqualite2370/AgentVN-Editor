[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$ExpectedSha256,
  [switch]$RequireSigned,
  [ValidatePattern('^[a-fA-F0-9]{40}$')][string]$ExpectedSignerThumbprint
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$file = Get-Item -LiteralPath $Installer
if ($file.PSIsContainer -or $file.Extension -ne ".exe") { throw "Expected a Windows NSIS EXE." }
$digest = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
if ($ExpectedSha256 -and $digest -ne $ExpectedSha256) {
  throw "INSTALLER_SHA256_MISMATCH: the input differs from the expected installer."
}
$signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
if ($RequireSigned -or $ExpectedSignerThumbprint) {
  if ($signature.Status -ne "Valid" -or $signature.SignatureType -ne "Authenticode" -or -not $signature.SignerCertificate) {
    throw "INSTALLER_SIGNATURE_INVALID: $($signature.Status) ($($signature.SignatureType))."
  }
  if ($ExpectedSignerThumbprint -and $signature.SignerCertificate.Thumbprint -ne $ExpectedSignerThumbprint) {
    throw "INSTALLER_SIGNER_MISMATCH: the embedded signer differs from the expected certificate."
  }
}
$zip = (Get-Command 7z -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $zip) { $zip = Join-Path $env:ProgramFiles "7-Zip\7z.exe" }
$scanner = $env:AGENTVN_GITLEAKS
if (-not $scanner) {
  $scanner = (Get-Command gitleaks -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $scanner) { $scanner = Join-Path $env:LOCALAPPDATA "AgentVN\publish-tools\gitleaks.exe" }
}
if (-not (Test-Path -LiteralPath $zip -PathType Leaf) -or
    -not [IO.Path]::IsPathRooted($scanner) -or -not (Test-Path -LiteralPath $scanner -PathType Leaf)) {
  throw "Installer audit requires 7-Zip and Gitleaks. No upload was performed."
}
$config = Join-Path $PSScriptRoot "publish-gitleaks.toml"
if (-not (Test-Path -LiteralPath $config -PathType Leaf)) { throw "Publish privacy configuration is missing." }
$listing = @(& $zip l -slt -sccUTF-8 -- $file.FullName)
if ($LASTEXITCODE -ne 0 -or $listing -notcontains "Type = Nsis") { throw "Unable to list the installer as NSIS." }
$separator = [Array]::IndexOf($listing, "----------")
if ($separator -lt 0 -or $separator -ge $listing.Count - 1) { throw "No auditable installer entries." }
$paths = @($listing[($separator + 1)..($listing.Count - 1)] |
  Where-Object { $_.StartsWith("Path = ") } | ForEach-Object { $_.Substring(7).Replace("\", "/") })
if (-not ($paths -contains "agentvn-editor.exe" -or $paths -contains "agentvn-player.exe")) {
  throw "The installer is not an AgentVN Editor or Player payload."
}
foreach ($path in $paths) {
  if ($path -match '^/|:|(^|/)\.\.(/|$)|[\x00-\x1f]' -or
      $path -match '(^|/)(\.git|\.codex|\.playwright-cli|error_log|embedded-cartridge)(/|$)' -or
      $path -match '(^|/)(\.env(\..*)?|\.npmrc|\.pypirc|\.netrc|credentials\.json|secrets\.json|release-package\.json)$' -or
      $path -match '\.(log|tmp|bak|vnproj|vncart|avnenv|db|db-wal|db-shm|sqlite3?|jks|keystore|pfx|p12|pem|key)$') {
    throw "Installer payload has a private or unsafe entry. Do not upload; inspect the build tree locally."
  }
}

$temp = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).Path.TrimEnd("\", "/")
$scratch = Join-Path $temp ("agentvn-installer-audit-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $scratch | Out-Null
try {
  & $zip x -y "-o$scratch" -- $file.FullName | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Installer extraction failed." }
  if ($paths -contains "agentvn-editor.exe") {
    $template = Join-Path $scratch "GameCli_framework\src-tauri\tauri.conf.json"
    if (-not (Test-Path -LiteralPath $template -PathType Leaf)) { throw "Installer is missing its Player template." }
    $identity = Get-Content -LiteralPath $template -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($identity.productName -cne "AgentVN Player" -or $identity.identifier -cne "com.agentvn.player" -or
        @($identity.app.windows).Count -ne 1 -or $identity.app.windows[0].title -cne 'AgentVN Player' -or
        $identity.bundle.resources -isnot [array] -or $identity.bundle.resources.Count -ne 0) {
      throw "Installer contains a project-specific Player template. Build from reviewed public sources before uploading."
    }
  }
  $ErrorActionPreference = "Continue"
  & $scanner dir $scratch --config $config --gitleaks-ignore-path $config --ignore-gitleaks-allow `
    --redact=100 --no-banner --exit-code 19 --max-decode-depth 2 --max-archive-depth 1 2>&1 | Out-Null
  $status = $LASTEXITCODE
  $ErrorActionPreference = "Stop"
  if ($status -eq 19) { throw "Installer content triggered a privacy rule. Do not upload." }
  if ($status -ne 0) { throw "Installer content scan failed. Do not upload." }
  if ($digest -ne (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash) {
    throw "Installer changed while it was being audited."
  }
  [pscustomobject]@{
    Status = "PASS"
    Entries = $paths.Count
    Sha256 = $digest
    Authenticode = $signature.Status.ToString()
    SignatureType = $signature.SignatureType.ToString()
    SignerThumbprint = $signature.SignerCertificate.Thumbprint
    Timestamped = $null -ne $signature.TimeStamperCertificate
  }
}
finally {
  $resolved = (Resolve-Path -LiteralPath $scratch).Path
  if ($resolved -cne $scratch -or -not $resolved.StartsWith($temp + "\", [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to clean an unexpected audit directory."
  }
  Remove-Item -LiteralPath $resolved -Recurse -Force
}
