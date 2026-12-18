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
  ./scripts/tirion-task.ps1 -Task T09-surgeon-tirion-subagent -ReviewNotes docs/build-log/T09-surgeon-tirion-subagent.review-1.md
#>
param(
  [Parameter(Mandatory = $true)][string]$Task,
  [string]$Prompt = '',
  [int]$TimeoutSeconds = 3600,
  # A review round: send the notes in this file to the same Tirion session instead of starting the spec again.
  [string]$ReviewNotes = '',
  # A folder holding node.exe 22.18 or later, put first on PATH.
  [string]$NodeDir = $env:AFTERLIFE_NODE_DIR,
  # A later run of the same spec (for example part-2): the receipt is <task>.<label>.json, so the first run's is kept.
  [string]$Label = ''
)

$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 splits a native argument at an embedded double quote, so Tirion would
# read the rest of the prompt as commands. Refuse such a prompt instead of sending half of it.
if ($Prompt.Contains('"')) { throw 'The prompt contains a double quote, which Windows PowerShell 5.1 would split. Use single quotes.' }
if ($Label -and $Label -notmatch '^[a-z0-9-]+$') { throw "Label must be lower-case letters, digits and hyphens: $Label" }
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

# Tirion's shell tool is denied: on this Windows machine its process launcher leaves every
# command suspended, so each one hung until it timed out. Tirion writes the code and the
# tests; the reviewer runs them and sends the results back to the same session.
$noShell = 'Your shell tool is turned off for this run because its process launcher hangs on this machine. Do not try to run commands. Write the code and its tests with care; a reviewer runs npm run typecheck and npm test and sends you the results.'

if ($ReviewNotes) {
  if (-not (Test-Path $ReviewNotes)) { throw "No review notes at $ReviewNotes" }
  $notes = (Resolve-Path $ReviewNotes).Path
  $instruction = "A reviewer checked your work for docs/tasks/$Task.md. Read the review notes in $notes and fix every point. Keep AGENTS.md. $noShell $Prompt"
  $result = Join-Path $logDir ([System.IO.Path]::GetFileNameWithoutExtension($ReviewNotes) + '.json')
} else {
  $instruction = "Implement the spec in docs/tasks/$Task.md. Follow AGENTS.md. $noShell $Prompt"
  $result = Join-Path $logDir $(if ($Label) { "$Task.$Label.json" } else { "$Task.json" })
}

Push-Location $root
try {
  & $bin --cd $root --prompt $instruction --format result-json --access workspace --deny-tool shell `
    --session-id $sessionId --resume-existing --timeout $TimeoutSeconds |
    Set-Content -Encoding utf8 $result
  $exitCode = $LASTEXITCODE
} finally {
  Pop-Location
}

# Keep a readable copy of the whole session next to the receipt.
$session = (Get-Content -Raw $result | ConvertFrom-Json).session_id
if ($session) {
  $html = [System.IO.Path]::ChangeExtension($result, '.html')
  & $bin sessions export $session --html --no-tool-outputs --output $html | Out-Null
  Remove-Item -Recurse -Force "$html.atif" -ErrorAction SilentlyContinue
}

Write-Host "Tirion finished $Task with exit code $exitCode. Receipt: $result"
exit $exitCode
