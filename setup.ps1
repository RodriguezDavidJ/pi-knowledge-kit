# Build (or update) the local PI knowledge corpus on Windows.
#   powershell -ExecutionPolicy Bypass -File setup.ps1             capture what's missing, then link, catalog and check
#   powershell -ExecutionPolicy Bypass -File setup.ps1 update      capture manuals re-published since (--all: everything)
#   powershell -ExecutionPolicy Bypass -File setup.ps1 summaries   optional: add summaries with your own API key
#   powershell -ExecutionPolicy Bypass -File setup.ps1 graph live  optional: watch your agent move through the docs
# Uses Node 24.6+ if you have it. Otherwise downloads a private copy into
# .runtime\ (nothing is installed; delete the folder to remove it).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # the progress bar makes downloads very slow in PowerShell 5
Set-Location -LiteralPath $PSScriptRoot

$version = 'v24.23.0'
$sums = @{
  'win-x64'   = '1a86b01b32f129527aaf4226c334a8f75a0d318fd021c9f05112f3b8bac08c25'
  'win-arm64' = 'b0cb4f8d5abca68fcdca28271d3971b0619e7d395e44141b0171149b8d54e77d'
}

function Test-NodeVersion($exe) {
  try { $v = & $exe --version } catch { return $false }
  if ("$v" -notmatch '^v(\d+)\.(\d+)\.') { return $false }
  return ([int]$Matches[1] -gt 24) -or ([int]$Matches[1] -eq 24 -and [int]$Matches[2] -ge 6)
}

function Get-PrivateNode($exe) {
  $cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  $name = if ($cpu -eq 'ARM64') { 'win-arm64' } else { 'win-x64' }
  $url = "https://nodejs.org/dist/$version/$name/node.exe"
  Write-Host "Downloading Node $version from nodejs.org ..."
  New-Item -ItemType Directory -Force (Split-Path $exe) | Out-Null
  $part = "$exe.part"
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $p = [Net.WebRequest]::GetSystemWebProxy()
    if ($p) { $p.Credentials = [Net.CredentialCache]::DefaultCredentials; [Net.WebRequest]::DefaultWebProxy = $p }
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $part
  } catch {
    Write-Host "Download failed: $url`n$($_.Exception.Message)`nInstall Node 24.6 or newer yourself and run setup again."
    exit 1
  }
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $part).Hash -ne $sums[$name]) {
    Remove-Item -LiteralPath $part
    Write-Host "The download's checksum is wrong, so it was deleted. Run setup again."
    exit 1
  }
  Move-Item -Force -LiteralPath $part -Destination $exe
}

$node = $null
$found = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $env:FORCE_PRIVATE_NODE -and $found -and (Test-NodeVersion $found.Source)) { $node = $found.Source }
if (-not $node) {
  $node = Join-Path $PSScriptRoot '.runtime\node.exe'
  if (-not (Test-Path -LiteralPath $node) -or -not (Test-NodeVersion $node)) { Get-PrivateNode $node }
}

# Use the Windows proxy setting, and company certificates in the Windows store.
if (-not $env:HTTPS_PROXY) {
  $target = [Uri]'https://docs-be.aveva.com'
  $proxy = [Net.WebRequest]::GetSystemWebProxy().GetProxy($target)
  if ($proxy -and $proxy.Host -ne $target.Host) { $env:HTTPS_PROXY = $proxy.AbsoluteUri }
}
$env:NODE_USE_ENV_PROXY = '1'
$env:NODE_USE_SYSTEM_CA = '1'
& $node tools\build.mjs @args
exit $LASTEXITCODE
