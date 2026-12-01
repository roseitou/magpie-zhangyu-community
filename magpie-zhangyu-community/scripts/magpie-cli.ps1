function Resolve-MagpieCli {
    param([string]$ExplicitPath)
    if ($ExplicitPath) {
        if (-not (Test-Path -LiteralPath $ExplicitPath -PathType Leaf)) { throw "找不到指定的 Magpie CLI：$ExplicitPath" }
        return (Resolve-Path -LiteralPath $ExplicitPath).Path
    }
    $command = Get-Command magpie.com -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $command) { $command = Get-Command magpie -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
    if ($command) { return $command.Source }
    foreach ($base in @($env:LOCALAPPDATA, $env:ProgramFiles, ${env:ProgramFiles(x86)})) {
        if (-not $base) { continue }
        foreach ($relative in @('Programs\magpie\magpie.com', 'magpie\magpie.com', 'Magpie\magpie.com')) {
            $candidate = Join-Path $base $relative
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
        }
    }
    throw '未找到 Magpie 命令行程序。请先安装 Magpie，或使用 -MagpiePath 指定 magpie.com 的完整路径。'
}
