# Step 15 deploy, run on my PC. From this folder:
#   powershell -ExecutionPolicy Bypass -File .\deploy-step15.ps1            (deploy)
#   powershell -ExecutionPolicy Bypass -File .\deploy-step15.ps1 -SeedOnly  (after signing up: copy the demo sales into my companies)
#
# Steps 11 to 15 share one sign-in database (D1 learn-mcp-steps-11-15-auth) and one BETTER_AUTH_SECRET, kept in
# ..\.env.steps-11-15 (git-ignored by the repo's ".env.*" rule, never printed). So I sign up once and the same
# account and companies work on all five servers. Neon: the same step-08 branch and Hyperdrive configs as step 10.
# Safe to run again.
param([switch]$SeedOnly)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$Step = "15"
$Name = "learn-mcp-step-$Step"
$Url = "https://$Name.huzaifarehan-dev.workers.dev"
$D1Name = "learn-mcp-steps-11-15-auth"
$SecretFile = Join-Path $PSScriptRoot "..\.env.steps-11-15"

function Step($text) { Write-Host "`n=== $text" -ForegroundColor Cyan }
function Run($cmd) { Write-Host "> $cmd"; cmd /c $cmd; if ($LASTEXITCODE -ne 0) { throw "Failed: $cmd" } }
function NewSecret($bytes) { (node -e "console.log(require('crypto').randomBytes($bytes).toString('base64url'))").Trim() }
function WriteNoBom($path, $text) { [IO.File]::WriteAllText((Join-Path $PSScriptRoot $path), $text, (New-Object Text.UTF8Encoding($false))) }
function Wrangler() { Get-Content wrangler.jsonc -Raw }
function SetPlaceholder($placeholder, $value) { (Wrangler).Replace($placeholder, $value) | ForEach-Object { WriteNoBom "wrangler.jsonc" $_ } }

function SeedMyCompanies {
  # db:seed needs the Neon OWNER connection string; step 10's .dev.vars already has it.
  if (-not (Test-Path .dev.vars)) { Copy-Item ..\step-10-skills-over-mcp\.dev.vars .dev.vars }
  $json = (cmd /c "npx wrangler d1 execute $D1Name --remote --json --command `"SELECT id, name FROM organization`" 2>nul") -join "`n"
  $orgs = ($json | ConvertFrom-Json)[0].results
  if (-not $orgs) { Write-Host "No companies yet. Connect $Url/mcp in Claude, sign up and create a company, then run this again."; return }
  foreach ($o in $orgs) { Write-Host "Seeding $($o.name)"; Run "npm run db:seed -- $($o.id)" }
}

if ($SeedOnly) { SeedMyCompanies; exit 0 }

Step "1. Installing packages"
Run "npm install"
Run "npm install-scripts approve workerd esbuild"
Run "npm rebuild workerd esbuild"

Step "2. Shared sign-in database (D1) for steps 11 to 15"
if ((Wrangler).Contains("REPLACE_WITH_STEPS_11_15_D1_ID")) {
  $list = (cmd /c "npx wrangler d1 list --json 2>&1") -join "`n"
  $m = [regex]::Match($list, '"uuid":\s*"([0-9a-f-]{36})",\s*"name":\s*"' + $D1Name + '"')
  if ($m.Success) { SetPlaceholder "REPLACE_WITH_STEPS_11_15_D1_ID" $m.Groups[1].Value }
  else {
    $d1 = (cmd /c "npx wrangler d1 create $D1Name --update-config=false 2>&1") -join "`n"
    if ($d1 -match '"database_id":\s*"([0-9a-f-]{36})"') { SetPlaceholder "REPLACE_WITH_STEPS_11_15_D1_ID" $Matches[1] }
    else { Write-Host $d1; throw "D1 was not created. If it says 10 databases, delete the D1 of a step that is already graded and run this again." }
  }
} else { Write-Host "D1 already in wrangler.jsonc." }
Run "echo y| npm run auth:migrate:remote"

Step "2b. Queues: this step's own import and event queues, each with a dead-letter queue (a queue has one consumer Worker)"
$queues = (cmd /c "npx wrangler queues list 2>&1") -join "`n"
foreach ($q in @("order-imports-step-15", "order-imports-step-15-dlq", "order-events-step-15", "order-events-step-15-dlq")) {
  if ($queues -match "\b$q\b") { Write-Host "$q already exists." } else { Run "npx wrangler queues create $q" }
}

Step "2c. Neon: new tables (migrations 010 to 013) on both databases of branch step-08"
# Uses the OWNER connection strings in .dev.vars (copied from step 10). The "" means: don't touch
# sales_connector's password, so steps 8 to 10 keep working with their Hyperdrive configs.
if (-not (Test-Path .dev.vars)) { Copy-Item ..\step-10-skills-over-mcp\.dev.vars .dev.vars }
Run "node --env-file=.dev.vars -e `"import('./db/migrate-all.mjs').then(m => m.migrateAll(process.env, console.log, ''))`""
# The generate-sales-report-step-15 Workflow is created by the deploy itself, from "workflows" in wrangler.jsonc.

Step "3. Build the widgets and typecheck"
Run "npm run build:widgets"
Run "npx wrangler types --env-file .dev.vars.example"
Run "npx tsc"
Run "npx tsc -p ui"

Step "4. Deploy, then the shared secret"
Run "npx wrangler deploy"
if (-not (Test-Path $SecretFile)) { WriteNoBom $SecretFile ("BETTER_AUTH_SECRET=" + (NewSecret 32)) }
$Secret = ((Get-Content $SecretFile -Raw) -replace '^\s*BETTER_AUTH_SECRET=', '').Trim()
$list = (cmd /c "npx wrangler secret list 2>&1") -join "`n"
if (-not $list.Contains("BETTER_AUTH_SECRET")) {
  $Secret | npx wrangler secret put BETTER_AUTH_SECRET
  if ($LASTEXITCODE -ne 0) { throw "secret put failed" }
}
try { Invoke-WebRequest "$Url/mcp" -Method Post -UseBasicParsing | Out-Null; Write-Host "Unexpected: /mcp answered without a token" -ForegroundColor Yellow }
catch { Write-Host "/mcp answers $($_.Exception.Response.StatusCode.value__) without a token (401 is right)." -ForegroundColor Green }
Write-Host "`nDEPLOYED $Url/mcp" -ForegroundColor Green
Write-Host "Next: connect it in Claude and ChatGPT, sign up, create a company, then run .\deploy-step$Step.ps1 -SeedOnly once."
