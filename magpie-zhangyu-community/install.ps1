[CmdletBinding()]
param([string]$MagpiePath)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'scripts\magpie-cli.ps1')
$cli = Resolve-MagpieCli -ExplicitPath $MagpiePath
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.name -ne 'opencode-zhangyu-community-auth') { throw '插件目录不正确。' }
foreach ($relative in @('index.mjs', 'src\session.mjs', 'src\community.mjs', 'browser-extension\manifest.json')) {
    if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot $relative) -PathType Leaf)) { throw "文件不完整，请完整解压安装包。缺少：$relative" }
}
Write-Host "正在安装章鱼社区积分适配器 $($manifest.version)…"
& $cli plugin add $PSScriptRoot
if ($LASTEXITCODE -ne 0) { throw 'Magpie 未能安装插件，请查看上方错误。' }
Write-Host ''
Write-Host '插件安装完成。请保留当前文件夹，Magpie 将从这里加载插件。'
Write-Host '下一步：'
Write-Host '1. 在系统默认的 Chrome / Edge 打开 chrome://extensions/ 或 edge://extensions/。'
Write-Host '2. 开启开发者模式，选择“加载已解压的扩展程序”，选择下面的文件夹：'
Write-Host (Join-Path $PSScriptRoot 'browser-extension')
Write-Host '3. 重启 Magpie，在“章鱼社区积分”提供方选择浏览器登录；在原站完成登录并点“授权连接”。'
Write-Host '4. 登录后在 Magpie 中选择社区图片模型。本安装脚本不修改默认模型，也不提交生图。'
Write-Host '每台电脑单独登录；完整说明见 INSTALL.zh-CN.md。'
