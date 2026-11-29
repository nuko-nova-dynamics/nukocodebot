$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$version = (Get-Content (Join-Path $repo 'package.json') -Raw | ConvertFrom-Json).engines.node
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
$node = Join-Path $HOME ".nuko/tools/node-v$version-win-$arch/node.exe"
if (!(Test-Path -LiteralPath $node) -or (& $node --version) -ne "v$version") {
    throw "Install Node $version at $node."
}
& $node (Join-Path $PSScriptRoot 'service.ts') install --repo $repo
exit $LASTEXITCODE
