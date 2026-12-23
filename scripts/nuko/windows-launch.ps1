param([Parameter(Mandatory)][ValidateSet('serve', 'update')][string]$Action)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$log = Join-Path $root 'server-stderr.log'
$request = $null
$updateArgs = @()
$folder = Join-Path $root 'update'
# A button request is claimed by renaming its mailbox, so exactly one process owns it. The job
# claims one it takes over under the same name.
$claim = Join-Path $folder "claim-$PID"
try {
    $claimed = $false
    if ($Action -eq 'update' -and (Test-Path (Join-Path $folder 'request'))) {
        # The server may take the request back first.
        try {
            Move-Item -LiteralPath (Join-Path $folder 'request') -Destination $claim -ErrorAction Stop
            $claimed = $true
        } catch {}
    }
    if ($claimed) {
        $inputLines = @(Get-Content -LiteralPath $claim)
        if ($inputLines.Count -eq 2 -and $inputLines[0] -cmatch '^nuko-[a-f0-9-]{36}$' -and $inputLines[1] -cmatch '^[a-f0-9]{40}$') {
            $request = $inputLines[0]
            $updateArgs = @('--request', $request, '--target', $inputLines[1])
        }
    }
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
    $tools = Join-Path $root 'tools'
    # A script must be able to run even if the build's own Node is missing; it installs that one.
    $newest = Get-ChildItem -LiteralPath $tools -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match "^node-v\d+\.\d+\.\d+-win-$arch$" -and (Test-Path (Join-Path $_.FullName 'node.exe')) } |
        Sort-Object { [version]($_.Name.Split('-')[1].Substring(1)) } -Descending |
        Select-Object -First 1
    if ($Action -eq 'serve') {
        $build = Get-Content (Join-Path $root 'current') -Raw | ConvertFrom-Json
        $version = (Get-Content (Join-Path $build 'package.json') -Raw | ConvertFrom-Json).engines.node
        if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'The installed build must pin an exact Node version.' }
        $node = Join-Path $tools "node-v$version-win-$arch/node.exe"
        if (!(Test-Path -LiteralPath $node)) {
            if (!$newest) { throw "Nuko needs Node $version on $env:COMPUTERNAME, and no private Node there can install it." }
            $node = Join-Path $newest.FullName 'node.exe'
        }
        & $node (Join-Path $PSScriptRoot 'windows-serve.ts')
    } else {
        if (!$newest) { throw 'Install a private Node runtime before updating Nuko.' }
        & (Join-Path $newest.FullName 'node.exe') (Join-Path $PSScriptRoot 'service.ts') update @updateArgs
        if ($LASTEXITCODE -ne 0) { throw 'The Nuko maintenance job exited unsuccessfully.' }
    }
    Remove-Item -LiteralPath $claim -Force -ErrorAction SilentlyContinue
    exit $LASTEXITCODE
} catch {
    if (Test-Path -LiteralPath $claim) {
        $id = @(Get-Content -LiteralPath $claim)[0]
        if ($id -cmatch '^nuko-[a-f0-9-]{36}$' -and !(Test-Path (Join-Path $folder "$id.json"))) {
            $temp = Join-Path $folder "$id.tmp"
            '{"status":"failed","commit":null,"step":null,"reason":"The Nuko maintenance job exited before recording a result. Check the service log."}' |
                Set-Content -LiteralPath $temp -Encoding Ascii
            Move-Item -LiteralPath $temp -Destination (Join-Path $folder "$id.json")
        }
        Remove-Item -LiteralPath $claim -Force -ErrorAction SilentlyContinue
    }
    if ((Test-Path $log) -and (Get-Item $log).Length -ge 1MB) { Clear-Content $log }
    Add-Content $log ('{0} launcher {1}: {2}' -f [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ'), $Action, $_.Exception.Message)
    throw
}
