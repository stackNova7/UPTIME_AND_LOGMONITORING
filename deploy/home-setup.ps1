# Creates .env.home for running the monitor on this computer behind Tailscale Funnel.
# Run from the repository root, after installing Tailscale and signing in:
#   powershell -ExecutionPolicy Bypass -File deploy\home-setup.ps1
#
# It reads this computer's Tailscale address, generates the database password and the sign-in
# secret, and writes them to .env.home. It never overwrites an existing .env.home (that would lock
# you out of the database it already set up) and never prints the secrets.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $root '.env.home'
$example = Join-Path $root '.env.home.example'

if (Test-Path $envFile) {
  Write-Host ".env.home already exists; leaving it as it is."
  exit 0
}

$tailscale = Get-Command tailscale -ErrorAction SilentlyContinue
$exe = if ($tailscale) { $tailscale.Source } else { Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe' }
if (-not (Test-Path $exe)) {
  Write-Host "Tailscale is not installed. Install it from https://tailscale.com/download/windows, sign in, then run this again."
  exit 1
}
$status = & $exe status --json | ConvertFrom-Json
$dnsName = "$($status.Self.DNSName)".TrimEnd('.')
if (-not $dnsName) {
  Write-Host "Tailscale is installed but not signed in. Open Tailscale, sign in, then run this again."
  exit 1
}
$publicUrl = "https://$dnsName"

function New-Secret {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

$text = Get-Content -Raw $example
$text = $text -replace '(?m)^PUBLIC_URL=.*$', "PUBLIC_URL=$publicUrl"
$text = $text -replace '(?m)^POSTGRES_PASSWORD=.*$', "POSTGRES_PASSWORD=$(New-Secret)"
$text = $text -replace '(?m)^BETTER_AUTH_SECRET=.*$', "BETTER_AUTH_SECRET=$(New-Secret)"
# UTF-8 without a byte order mark, which Docker Compose reads cleanly.
[System.IO.File]::WriteAllText($envFile, $text, (New-Object System.Text.UTF8Encoding($false)))

Write-Host "Wrote .env.home for $publicUrl (secrets generated, not shown)."
Write-Host ""
Write-Host "Next:"
Write-Host "  docker compose -p upm-home -f docker-compose.yml -f docker-compose.home.yml --env-file .env.home up -d --build"
Write-Host "  & `"$exe`" funnel --bg 8080"
Write-Host "Then open $publicUrl and create your account (the first one is the only one allowed)."
