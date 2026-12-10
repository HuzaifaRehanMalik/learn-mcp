# Step 08 deploy, run by Claude on this PC (no questions asked). From this folder:
#   powershell -ExecutionPolicy Bypass -File .\deploy-step08.ps1
# Neon is already migrated by Claude (both databases on branch step-08). This script does the Cloudflare side:
# npm install, D1 + its migrations, KV, two Hyperdrive configs, the embeddings (real bge-m3 via your wrangler login),
# the retrieval eval, the production secret, and the deploy.
# It reads the sales_connector password from .env.connector (git-ignored by the repo's ".env.*" rule) and never prints it.
# Safe to run again. Delete this file and .env.connector before you commit.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$ProdHost = "ep-crimson-sun-amrbhppe.c-5.us-east-1.aws.neon.tech"   # Neon branch step-08
$Url = "https://learn-mcp-step-08.huzaifarehan-dev.workers.dev"

function Step($text) { Write-Host "`n=== $text" -ForegroundColor Cyan }
function Run($cmd) { Write-Host "> $cmd"; cmd /c $cmd; if ($LASTEXITCODE -ne 0) { throw "Failed: $cmd" } }
function NewSecret($bytes) { (node -e "console.log(require('crypto').randomBytes($bytes).toString('base64url'))").Trim() }
function WriteNoBom($path, $text) { [IO.File]::WriteAllText((Join-Path $PSScriptRoot $path), $text, (New-Object Text.UTF8Encoding($false))) }
function Wrangler() { Get-Content wrangler.jsonc -Raw }
function SetPlaceholder($placeholder, $value) { (Wrangler).Replace($placeholder, $value) | ForEach-Object { WriteNoBom "wrangler.jsonc" $_ } }

if (-not (Test-Path .env.connector)) { throw ".env.connector is missing (Claude writes it). Nothing was changed." }
$ProdPw = ((Get-Content .env.connector -Raw) -replace '^\s*CONNECTOR_PASSWORD=', '').Trim()

Step "1. Installing packages"
Run "npm install"
Run "npm install-scripts approve workerd esbuild"
Run "npm rebuild workerd esbuild"

Step "2. Sign-in database (D1) with the tenants table"
if ((Wrangler).Contains("REPLACE_WITH_STEP_08_D1_ID")) {
  $d1 = (cmd /c "npx wrangler d1 create learn-mcp-step-08-auth --update-config=false 2>&1") -join "`n"
  if ($d1 -match '"database_id":\s*"([0-9a-f-]{36})"') { SetPlaceholder "REPLACE_WITH_STEP_08_D1_ID" $Matches[1] }
  else {
    $list = (cmd /c "npx wrangler d1 list --json 2>&1") -join "`n"
    $m = [regex]::Match($list, '"uuid":\s*"([0-9a-f-]{36})",\s*"name":\s*"learn-mcp-step-08-auth"')
    if ($m.Success) { SetPlaceholder "REPLACE_WITH_STEP_08_D1_ID" $m.Groups[1].Value } else { Write-Host $d1; throw "D1 was not created (10-database limit?)." }
  }
} else { Write-Host "D1 already in wrangler.jsonc." }
Run "echo y| npm run auth:migrate:remote"

Step "3. Per-company cache (KV)"
if ((Wrangler).Contains("REPLACE_WITH_CACHE_KV_ID")) {
  $kv = (cmd /c "npx wrangler kv namespace create learn-mcp-step-08-cache --update-config=false 2>&1") -join "`n"
  if ($kv -match '"id":\s*"([0-9a-f]{32})"' -or $kv -match '\b([0-9a-f]{32})\b') { SetPlaceholder "REPLACE_WITH_CACHE_KV_ID" $Matches[1] }
  else { Write-Host $kv; throw "KV namespace was not created." }
} else { Write-Host "KV already in wrangler.jsonc." }

Step "4. Hyperdrive x2 (caching OFF, as sales_connector)"
function EnsureHyperdrive($placeholder, $name, $db) {
  if (-not (Wrangler).Contains($placeholder)) { Write-Host "$name already in wrangler.jsonc."; return }
  $conn = "postgresql://sales_connector:$ProdPw@$ProdHost/$($db)?sslmode=require"
  $out = ((cmd /c "npx wrangler hyperdrive create $name --connection-string=`"$conn`" --caching-disabled --update-config=false 2>&1") -join "`n").Replace($ProdPw, "***")
  if ($out -match '"id":\s*"([0-9a-f]{32})"' -or $out -match '\b([0-9a-f]{32})\b') { SetPlaceholder $placeholder $Matches[1] }
  else { Write-Host $out; throw "Hyperdrive $name was not created." }
}
EnsureHyperdrive "REPLACE_WITH_HYPERDRIVE_ID" "learn-mcp-step-08" "neondb"
EnsureHyperdrive "REPLACE_WITH_ENTERPRISE_HYPERDRIVE_ID" "learn-mcp-step-08-enterprise" "enterprise"

Step "5. Embeddings with the real bge-m3 model (as sales_connector, through RLS)"
$env:EMBED_DATABASE_URL = "postgresql://sales_connector:$ProdPw@$ProdHost/neondb?sslmode=require"
Run "npm run embed -- demo a"
$env:EMBED_DATABASE_URL = "postgresql://sales_connector:$ProdPw@$ProdHost/enterprise?sslmode=require"
Run "npm run embed -- demo b"
Remove-Item Env:EMBED_DATABASE_URL

Step "5b. Retrieval eval with bge-m3 (report only; Claude tunes the threshold from it)"
cmd /c "npm run eval:retrieval"
Write-Host "eval exit code: $LASTEXITCODE"

Step "5c. Typecheck"
Run "npx wrangler types --env-file .dev.vars.example"
Run "npx tsc"

Step "6. Production secret and deploy"
$list = (cmd /c "npx wrangler secret list 2>&1") -join "`n"
if (-not $list.Contains("BETTER_AUTH_SECRET")) {
  NewSecret 32 | npx wrangler secret put BETTER_AUTH_SECRET
  if ($LASTEXITCODE -ne 0) { throw "secret put failed" }
}
Run "npx wrangler deploy"
try { Invoke-WebRequest "$Url/mcp" -Method Post -UseBasicParsing | Out-Null; Write-Host "Unexpected: /mcp answered without a token" -ForegroundColor Yellow }
catch { Write-Host "/mcp answers $($_.Exception.Response.StatusCode.value__) without a token (401 is right)." -ForegroundColor Green }
Write-Host "`nDEPLOYED $Url/mcp" -ForegroundColor Green
