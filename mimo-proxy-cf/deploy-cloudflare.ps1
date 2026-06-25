param(
    [string]$ProxyKey = $env:MIMO_PROXY_KEY,
    [string]$ClientId = $env:MIMO_CLIENT_ID,
    [string]$ClientSeed = $env:MIMO_CLIENT_SEED,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

function Assert-Command {
    param(
        [string]$Name,
        [string]$Hint
    )

    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        throw "$Name was not found. $Hint"
    }
}

function New-RandomToken {
    param([string]$Prefix)
    return $Prefix + [guid]::NewGuid().ToString("N")
}

function Invoke-Wrangler {
    param([string[]]$WranglerArgs)

    npx wrangler@latest @WranglerArgs
    if ($LASTEXITCODE -ne 0) {
        throw "wrangler $($WranglerArgs -join ' ') failed"
    }
}

function Set-WranglerSecret {
    param(
        [string]$Name,
        [string]$Value
    )

    Write-Host "[secret] $Name"
    $Value | npx wrangler@latest secret put $Name
    if ($LASTEXITCODE -ne 0) {
        throw "wrangler secret put $Name failed"
    }
}

Set-Location $PSScriptRoot

Assert-Command "node" "Install Node.js 18 or newer first: https://nodejs.org/"
Assert-Command "npm" "Install npm with Node.js first."

Write-Host "[ok] Node.js $(node -v)"
Write-Host "[ok] npm $(npm -v)"

if (-not $ProxyKey) {
    $generated = New-RandomToken "sk-mimo-"
    $inputValue = Read-Host "Input MIMO_PROXY_KEY, or press Enter to use $generated"
    $ProxyKey = if ($inputValue) { $inputValue } else { $generated }
}

if (-not $ClientId -and -not $ClientSeed) {
    $generated = New-RandomToken "mimo-cf-seed-"
    $inputValue = Read-Host "Input MIMO_CLIENT_SEED, or press Enter to use a random stable seed"
    $ClientSeed = if ($inputValue) { $inputValue } else { $generated }
}

Write-Host ""
Write-Host "Proxy key for testing:"
Write-Host $ProxyKey
Write-Host ""

if ($DryRun) {
    Write-Host "[dry-run] Would write MIMO_PROXY_KEY and client identity secret, then run wrangler deploy."
    exit 0
}

npx wrangler@latest whoami
if ($LASTEXITCODE -ne 0) {
    Write-Host "[login] Opening Cloudflare login..."
    Invoke-Wrangler @("login")
}

Set-WranglerSecret "MIMO_PROXY_KEY" $ProxyKey
if ($ClientId) {
    Set-WranglerSecret "MIMO_CLIENT_ID" $ClientId
} else {
    Set-WranglerSecret "MIMO_CLIENT_SEED" $ClientSeed
}

Write-Host "[deploy] Deploying Cloudflare Worker..."
Invoke-Wrangler @("deploy")

Write-Host ""
Write-Host "[done] Deployment finished. Use the Worker URL printed by Wrangler."
Write-Host "Authorization header: Bearer $ProxyKey"
