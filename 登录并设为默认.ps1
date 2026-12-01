$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'scripts\magpie-cli.ps1')
$cli = Resolve-MagpieCli
Write-Host '即将通过系统默认浏览器打开普通标签页，可沿用已有的章鱼登录状态。'
Write-Host '首次请先在浏览器加载配套扩展 browser-extension；详见该文件夹中的 README.md。'
Write-Host '在章鱼页面右上角点击“授权连接”，未登录时在原站正常登录即可。'
& $cli plugin login zhangyu-community oauth
if ($LASTEXITCODE -ne 0) { throw '登录未成功，未修改默认生图模型。' }
$available = @(& $cli models | Select-String -Pattern 'zhangyu-community/' | ForEach-Object { $_.Line })
if (-not $available.Count) { throw '尚未读取到社区图片模型，请在 Magpie 中刷新提供方模型列表。' }
$available | ForEach-Object { Write-Host $_ }
$preferred = 'zhangyu-community/gpt-image-2.5'
$choice = if ($available | Where-Object { $_ -match [regex]::Escape($preferred) + '(?:\s|$)' }) { $preferred } else { Read-Host '请粘贴上方完整的 zhangyu-community/模型ID' }
if (-not ($choice -like 'zhangyu-community/*') -or -not ($available | Where-Object { $_ -match [regex]::Escape($choice) + '(?:\s|$)' })) { throw '所选模型不在社区列表中，未修改默认值。' }
& $cli settings set imageGen $choice
if ($LASTEXITCODE -ne 0) { throw '默认生图模型设置失败。' }
Write-Host '已切换到社区积分生图。社区优先扣福利积分，福利不足仍可能扣永久积分。'
Write-Host '可运行 node scripts/diagnose.mjs 做只读诊断；该命令不会提交生图。'
