# Launch the live 3D PI System Knowledge Graph viewer on Windows.
#   .\viz\live.ps1
#   .\viz\live.ps1 --port 4647
#   .\viz\live.ps1 --corpus path\to\pi-knowledge
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot

function Test-VizNode($exe) {
  try { $v = & $exe --version } catch { return $false }
  if ("$v" -notmatch '^v(\d+)\.') { return $false }
  return [int]$Matches[1] -ge 20
}

$node = $null
$runtimeNode = Join-Path $repo '.runtime\node.exe'
if (Test-Path -LiteralPath $runtimeNode) {
  if (Test-VizNode $runtimeNode) { $node = $runtimeNode }
}
if (-not $node) {
  $found = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found -and (Test-VizNode $found.Source)) { $node = $found.Source }
}

if ($node) {
  & $node (Join-Path $PSScriptRoot 'graph.mjs') live @args
  exit $LASTEXITCODE
}

& (Join-Path $repo 'setup.ps1') graph live @args
exit $LASTEXITCODE
