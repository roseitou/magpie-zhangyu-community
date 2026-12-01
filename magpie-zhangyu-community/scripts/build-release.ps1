[CmdletBinding()]
param([string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$sourceRoot = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $sourceRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $sourceRoot 'dist' }
$releaseName = "$($manifest.name)-$($manifest.version)"
$null = New-Item -ItemType Directory -Path $OutputDirectory -Force
$releaseRoot = Join-Path $OutputDirectory $releaseName
$archive = "$releaseRoot.zip"
if ((Test-Path -LiteralPath $releaseRoot) -or (Test-Path -LiteralPath $archive)) { throw "输出已存在，请选择新的 -OutputDirectory：$releaseRoot" }
# Explicit files only. Never include caches, local credentials, config or logs.
$files = @(
    'index.mjs', 'package.json', 'README.md', 'INSTALL.zh-CN.md', 'LICENSE',
    'install.ps1', 'install.cmd', '登录并设为默认.ps1',
    'src/browser-login.mjs', 'src/community.mjs', 'src/cookies.mjs',
    'src/errors.mjs', 'src/journal.mjs', 'src/session.mjs',
    'browser-extension/background.mjs', 'browser-extension/content.js',
    'browser-extension/manifest.json', 'browser-extension/README.md',
    'scripts/diagnose.mjs', 'scripts/check-browser.mjs', 'scripts/magpie-cli.ps1',
    'scripts/build-release.ps1', 'test/adapter.test.mjs', 'test/browser-login.test.mjs'
)
foreach ($relative in $files) {
    if (-not (Test-Path -LiteralPath (Join-Path $sourceRoot $relative) -PathType Leaf)) { throw "缺少发行文件：$relative" }
}
foreach ($relative in $files) {
    $destination = Join-Path $releaseRoot $relative
    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force
    Copy-Item -LiteralPath (Join-Path $sourceRoot $relative) -Destination $destination
}
$checksums = foreach ($relative in $files) {
    $hash = (Get-FileHash -LiteralPath (Join-Path $releaseRoot $relative) -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $relative"
}
[IO.File]::WriteAllLines((Join-Path $releaseRoot 'SHA256SUMS.txt'), [string[]]$checksums, [Text.UTF8Encoding]::new($false))
Compress-Archive -LiteralPath $releaseRoot -DestinationPath $archive -CompressionLevel Optimal
$archiveHash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText("$archive.sha256.txt", "$archiveHash  $releaseName.zip`n", [Text.UTF8Encoding]::new($false))
[pscustomobject]@{ archive = (Resolve-Path -LiteralPath $archive).Path; sha256 = $archiveHash; fileCount = $files.Count + 1 }
