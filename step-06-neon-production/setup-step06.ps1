# Step 06 setup: does YOUR-TODO.md steps 1-10 in one go. Run it from this folder in PowerShell:
#   cd D:\Study\learn-mcp\step-06-neon-production
#   powershell -ExecutionPolicy Bypass -File .\setup-step06.ps1
# After you sign up on the deployed server, seed your company with:
#   powershell -ExecutionPolicy Bypass -File .\setup-step06.ps1 -SeedOrg <your organization id>
# Safe to run again: it skips what is already done.
# It asks for ONE thing: the neondb_owner password (Neon console > learn-mcp > Connect > show password).
# Every other secret is generated here and written only to git-ignored .dev.vars / .env.step06. Nothing is printed.
# Delete this file before you commit (like YOUR-TODO.md).
param([string]$SeedOrg = "")
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

# The three Neon branches' hosts (not secret; the password is).
$H = "c-5.us-east-1.aws.neon.tech"
$ProdHost = "ep-wild-surf-amce74n9.$H"     # branch step-06 (production)
$DevHost  = "ep-long-surf-amyksxs5.$H"     # branch step-06-dev
$TestHost = "ep-hidden-bread-amp0c6xj.$H"  # branch step-06-test

function Step($text) { Write-Host "`n=== $text" -ForegroundColor Cyan }
function Run($cmd) { Write-Host "> $cmd"; cmd /c $cmd; if ($LASTEXITCODE -ne 0) { throw "Failed: $cmd" } }
function NewSecret($bytes) { (node -e "console.log(require('crypto').randomBytes($bytes).toString('base64url'))").Trim() }
function OwnerUrl($hostName, $pw) { "postgresql://neondb_owner:$([uri]::EscapeDataString($pw))@$hostName/neondb?sslmode=require" }
function WriteNoBom($path, $text) { [IO.File]::WriteAllText((Join-Path $PSScriptRoot $path), $text, (New-Object Text.UTF8Encoding($false))) }

$secure = Read-Host "Paste the neondb_owner password from the Neon console" -AsSecureString
$OwnerPw = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
$OwnerPw = $OwnerPw.Trim()
# Pasted the whole connection string instead? Take the password out of it.
if ($OwnerPw -match '^postgres(ql)?://[^:]+:([^@]+)@') { $OwnerPw = [uri]::UnescapeDataString($Matches[2]) }
if (-not $OwnerPw) { throw "No password given." }

if ($SeedOrg) {
  Step "Copying the demo sales into company $SeedOrg (production branch)"
  $env:DATABASE_URL = OwnerUrl $ProdHost $OwnerPw
  try { Run "npm run db:seed -- $SeedOrg" } finally { Remove-Item Env:DATABASE_URL }
  Write-Host "`nDone. Ask Claude in claude.ai: 'Show me our 10 most recent orders.'" -ForegroundColor Green
  exit 0
}

Step "1. Installing packages"
Run "npm install"
Run "npm install-scripts approve workerd esbuild"
Run "npm rebuild workerd esbuild"

Step "Checking the password with Neon before changing anything"
$env:CHECK_URL = OwnerUrl $DevHost $OwnerPw
node -e "const c=new (require('pg').Client)({connectionString:process.env.CHECK_URL});c.connect().then(()=>c.end()).then(()=>console.log('Password OK.'),e=>{console.log('Neon said: '+e.message);process.exit(1)})"
$ok = $LASTEXITCODE -eq 0
Remove-Item Env:CHECK_URL
if (-not $ok) { throw "That password didn't work. Nothing was changed. Copy it again from Neon (see YOUR-TODO.md) and run the script again." }

Step "Writing .dev.vars and .env.step06 (git-ignored, never printed)"
if (Test-Path .dev.vars) { Move-Item .dev.vars .dev.vars.old -Force; Write-Host "Your old .dev.vars is now .dev.vars.old" }
$DevPw = NewSecret 24
$ProdPw = NewSecret 24
WriteNoBom ".dev.vars" @"
BETTER_AUTH_SECRET=$(NewSecret 32)
BETTER_AUTH_URL=http://localhost:8787
DATABASE_URL=$(OwnerUrl $DevHost $OwnerPw)
CONNECTOR_PASSWORD=$DevPw
"@
# For `npm run dev` (local Hyperdrive) and `npm test`. Load with: Get-Content .env.step06 | % { $k,$v = $_ -split '=',2; Set-Item "env:$k" $v }
WriteNoBom ".env.step06" @"
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=postgresql://sales_connector:$DevPw@$DevHost/neondb?sslmode=require
TEST_DATABASE_URL=$(OwnerUrl $TestHost $OwnerPw)
"@

Step "2. This step's sign-in database (D1)"
if ((Get-Content wrangler.jsonc -Raw).Contains("REPLACE_WITH_STEP_06_D1_ID")) {
$d1 = (cmd /c "npx wrangler d1 create learn-mcp-step-06-auth --update-config=false 2>&1") -join "`n"
if ($d1 -match '"database_id":\s*"([0-9a-f-]{36})"') { $d1Id = $Matches[1] }
else {
  Write-Host $d1
  $d1Id = Read-Host "Could not create it (maybe it exists). Paste its database_id (npx wrangler d1 list shows it)"
}
(Get-Content wrangler.jsonc -Raw).Replace("REPLACE_WITH_STEP_06_D1_ID", $d1Id) | ForEach-Object { WriteNoBom "wrangler.jsonc" $_ }
} else { Write-Host "D1 is already created (its id is in wrangler.jsonc)." }
Run "echo y| npm run auth:migrate:remote" # piped input: wrangler doesn't stop to ask "are you sure?"

Step "6-7. Giving sales_connector its passwords (the tables are already migrated on Neon)"
Run "npm run db:migrate"                                   # dev branch, from .dev.vars
$env:DATABASE_URL = OwnerUrl $ProdHost $OwnerPw; $env:CONNECTOR_PASSWORD = $ProdPw
try { Run "npm run db:migrate" } finally { Remove-Item Env:DATABASE_URL, Env:CONNECTOR_PASSWORD }

Step "8. Hyperdrive in front of step-06, as sales_connector, caching OFF"
if ((Get-Content wrangler.jsonc -Raw).Contains("REPLACE_WITH_HYPERDRIVE_ID")) {
$hdConn = "postgresql://sales_connector:$ProdPw@$ProdHost/neondb?sslmode=require"
$hd = (cmd /c "npx wrangler hyperdrive create learn-mcp-step-06 --connection-string=`"$hdConn`" --caching-disabled --update-config=false 2>&1") -join "`n"
$hd = $hd.Replace($ProdPw, "***")
if ($hd -match '"id":\s*"([0-9a-f]{32})"' -or $hd -match '\b([0-9a-f]{32})\b') { $hdId = $Matches[1] }
else { Write-Host $hd; throw "Hyperdrive was not created. Send Claude the text above." }
(Get-Content wrangler.jsonc -Raw).Replace("REPLACE_WITH_HYPERDRIVE_ID", $hdId) | ForEach-Object { WriteNoBom "wrangler.jsonc" $_ }
} else {
  # Hyperdrive exists already: point it at this run's new connector password.
  $hdId = ([regex]::Match((Get-Content wrangler.jsonc -Raw), '"id":\s*"([0-9a-f]{32})"')).Groups[1].Value
  cmd /c "npx wrangler hyperdrive update $hdId --origin-password=$ProdPw >nul 2>&1"
  if ($LASTEXITCODE -ne 0) { throw "Updating Hyperdrive's password failed. Send Claude this message." }
  Write-Host "Hyperdrive already existed; its password is updated."
}

Step "9. Typecheck and tests (against step-06-test)"
Run "npm run typecheck"
$env:NODE_OPTIONS = "--max-old-space-size=4096"
$env:TEST_DATABASE_URL = OwnerUrl $TestHost $OwnerPw
try { Run "npm test" } finally { Remove-Item Env:TEST_DATABASE_URL }

Step "10. Production secret and deploy"
$prodSecret = NewSecret 32
$prodSecret | npx wrangler secret put BETTER_AUTH_SECRET
if ($LASTEXITCODE -ne 0) { throw "secret put failed" }
Run "npm run deploy"
try { Invoke-WebRequest "https://learn-mcp-step-06.huzaifarehan-dev.workers.dev/mcp" -Method Post -UseBasicParsing | Out-Null; Write-Host "Unexpected: /mcp answered without a token" -ForegroundColor Yellow }
catch { Write-Host "/mcp answers $($_.Exception.Response.StatusCode.value__) without a token (401 is right)." -ForegroundColor Green }

Write-Host "`nAll done. Next: YOUR-TODO.md step 11 (connect in claude.ai and sign up), then run this script with -SeedOrg <id>." -ForegroundColor Green
