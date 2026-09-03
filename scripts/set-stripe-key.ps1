<#
.SYNOPSIS
  Writes a secret into .env.local without it ever being echoed, logged, or
  landing in shell history.

.DESCRIPTION
  Reads the value with Read-Host -AsSecureString, so it is never displayed while
  typing and never becomes a command-line argument that ps/history could capture.
  Validates it before writing, then replaces exactly one KEY= line in .env.local
  and leaves every other byte of the file alone.

  For STRIPE_SECRET_KEY it refuses a live key outright. That refusal is a
  SECOND, independent line of defence: lib/billing/stripe.ts already refuses to
  construct a client with a live key, but a live key sitting in .env.local at
  all is a hazard worth never creating. This account also runs Dropio, which
  takes real money.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\set-stripe-key.ps1
  powershell -ExecutionPolicy Bypass -File scripts\set-stripe-key.ps1 -Name STRIPE_WEBHOOK_SECRET
#>
param(
  [string]$Name = "STRIPE_SECRET_KEY",
  [string]$EnvFile = ".env.local"
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$path = Join-Path $root $EnvFile
if (-not (Test-Path $path)) { Write-Host "No $EnvFile at $path" -ForegroundColor Red; exit 1 }

Write-Host ""
Write-Host "  Vozio - set $Name in $EnvFile" -ForegroundColor Cyan
Write-Host "  Paste the value and press Enter. Nothing will be shown as you type."
Write-Host ""

$secure = Read-Host "  $Name" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try   { $value = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
$value = $value.Trim()

if ([string]::IsNullOrWhiteSpace($value)) {
  Write-Host "`n  Nothing entered. $EnvFile not touched." -ForegroundColor Yellow; exit 1
}

# --- validation -------------------------------------------------------------
if ($Name -eq "STRIPE_SECRET_KEY") {
  if ($value.StartsWith("sk_live_") -or $value.StartsWith("rk_live_")) {
    $value = $null
    Write-Host "`n  REFUSED: that is a LIVE key." -ForegroundColor Red
    Write-Host "  This account also runs Dropio with real customers. Test keys only." -ForegroundColor Red
    Write-Host "  $EnvFile has not been modified." -ForegroundColor Red
    exit 1
  }
  if (-not ($value.StartsWith("sk_test_") -or $value.StartsWith("rk_test_"))) {
    $value = $null
    Write-Host "`n  REFUSED: does not look like a Stripe secret key (expected sk_test_ or rk_test_)." -ForegroundColor Red
    Write-Host "  $EnvFile has not been modified." -ForegroundColor Red
    exit 1
  }
  if ($value -match '\s') {
    $value = $null
    Write-Host "`n  REFUSED: value contains whitespace - a partial paste?" -ForegroundColor Red
    exit 1
  }
}
if ($Name -eq "STRIPE_WEBHOOK_SECRET" -and -not $value.StartsWith("whsec_")) {
  $value = $null
  Write-Host "`n  REFUSED: expected a whsec_... signing secret." -ForegroundColor Red
  exit 1
}

# --- write ------------------------------------------------------------------
$text = [System.IO.File]::ReadAllText($path)
$pattern = "(?m)^$([Regex]::Escape($Name))=.*$"
if ($text -match $pattern) {
  $text = [Regex]::Replace($text, $pattern, "$Name=$value")
} else {
  if (-not $text.EndsWith("`n")) { $text += "`r`n" }
  $text += "$Name=$value`r`n"
}
[System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))

$len = $value.Length
$prefix = $value.Substring(0, [Math]::Min(11, $len))
$value = $null
[GC]::Collect()

Write-Host ""
Write-Host "  OK  $Name written to $EnvFile" -ForegroundColor Green
Write-Host "      $prefix... ($len chars)  - value not printed" -ForegroundColor DarkGray
Write-Host ""
