<#
.SYNOPSIS
  Hands one build spec from docs/tasks to Tirion, headless, and keeps the receipt.

.DESCRIPTION
  Every piece of AFTERLIFE's code is written by Tirion from a spec in docs/tasks.
  This script sends the spec to Tirion with AGENTS.md in force, waits for the run,
  and saves Tirion's JSON result (answer, outcome, session id, cost) to
  docs/build-log/<task>.json, so anyone can see which Tirion session built what.

.EXAMPLE
  ./scripts/tirion-task.ps1 -Task T01-skeleton-and-shop-db
  ./scripts/tirion-task.ps1 -Task T02-payments-service -Prompt "Also add a test for refunds of refunded charges."
#>
param(
  [Parameter(Mandatory = $true)][string]$Task,
  [string]$Prompt = '',
  [int]$TimeoutSeconds = 3600,
  # Send -Prompt to the same session as review notes instead of starting the spec again.
  [switch]$FollowUp,
  # A folder holding node.exe 22.18 or later, put first on PATH for Tirion's shell.
  [string]$NodeDir = $env:AFTERLIFE_NODE_DIR
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$spec = Join-Path $root "docs/tasks/$Task.md"
if (-not (Test-Path $spec)) { throw "No spec at $spec" }

if ($NodeDir) { $env:PATH = "$NodeDir;$env:PATH" }
$nodeVersion = [version]((node --version).TrimStart('v'))
if ($nodeVersion -lt [version]'22.18.0') { throw "Node $nodeVersion is too old: Omega and type stripping need 22.18 or later. Pass -NodeDir." }

if (-not $env:TIRION_HOME) { $env:TIRION_HOME = Join-Path $HOME '.tirion' }
$tirion = Get-Command tirion -ErrorAction SilentlyContinue
$bin = if ($tirion) { $tirion.Source } else { Join-Path $env:LOCALAPPDATA 'Programs/tirion/tirion.exe' }

$logDir = Join-Path $root 'docs/build-log'
New-Item -ItemType Directory -Force $logDir | Out-Null
$sessionId = "build-$Task".ToLower()

if ($FollowUp) {
  # A review round: the same Tirion session gets the reviewer's notes and fixes its own work.
  $instruction = "Review notes on your work for docs/tasks/$Task.md. Fix every point, keep AGENTS.md, and run npm test and npm run typecheck before you finish. $Prompt"
  $result = Join-Path $logDir ("$Task.review-{0}.json" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
} else {
  $instruction = "Implement the spec in docs/tasks/$Task.md. Follow AGENTS.md. Run npm test and npm run typecheck before you finish. If a PowerShell command hangs, stop it and run it through cmd /c instead. $Prompt"
  $result = Join-Path $logDir "$Task.json"
}

# The OS shell sandbox is off because on Windows it stops node's test runner from starting
# its child processes. Network stays limited to the npm registry.
& $bin --cd $root --prompt $instruction --format result-json --access workspace --shell-sandbox off `
  --allow-network=registry.npmjs.org --session-id $sessionId --resume-existing --timeout $TimeoutSeconds |
  Set-Content -Encoding utf8 $result
$exitCode = $LASTEXITCODE

# Keep a readable copy of the whole session next to the receipt.
$session = (Get-Content -Raw $result | ConvertFrom-Json).session_id
if ($session) {
  $html = [System.IO.Path]::ChangeExtension($result, '.html')
  & $bin sessions export $session --html --no-tool-outputs --output $html | Out-Null
  Remove-Item -Recurse -Force "$html.atif" -ErrorAction SilentlyContinue
}

Write-Host "Tirion finished $Task with exit code $exitCode. Receipt: $result"
exit $exitCode
