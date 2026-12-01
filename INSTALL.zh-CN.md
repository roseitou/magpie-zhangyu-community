# 章鱼社区积分适配器：独立安装

此包可以复制到另一台电脑，作为 Magpie 的本地提供方插件安装。包含提供方源码、浏览器登录扩展、Windows 安装入口、诊断脚本和模拟测试。无需原电脑、Codex、npm 依赖或另行配置章鱼 API Key。

提供方版本：0.3.4；浏览器扩展版本：0.3.2。扩展与提供方版本可以不同，0.3.4 已包含此前的登录兼容修复。

## Windows 快速安装

1. 在目标电脑安装并运行 Magpie。
2. 将 ZIP 完整解压到准备长期保留的文件夹。不要在 ZIP 预览中直接运行脚本；安装后不要删除或移动这个文件夹。
3. 双击 `install.cmd`。脚本会寻找 Magpie 的命令行程序，并将当前文件夹注册为本地插件，不需要管理员权限。
4. 在系统默认的 Chrome 打开 `chrome://extensions/`，或在默认的 Edge 打开 `edge://extensions/`。开启“开发者模式”，点击“加载已解压的扩展程序”，选择解压目录里的 `browser-extension` 文件夹。允许扩展访问章鱼站点。
5. 重启 Magpie，在“提供方”中找到“章鱼社区积分”，选择“浏览器登录章鱼社区”。浏览器会打开普通标签页，沿用这台电脑当前浏览器的登录状态。
6. 在原站完成本人登录，并在右上角“连接本机 Magpie · 0.3.2”中点击“授权连接”。显示连接成功后，回到 Magpie 检查登录结果。
7. 在 Magpie 的生图模型设置中选择该提供方实际列出的 `zhangyu-community/模型ID`。安装脚本不会修改默认生图模型，也不会测试生图。

浏览器扩展需要本人加载，安装脚本不会替你安装或开启扩展。其他默认浏览器可能无法使用此扩展；可以在 Magpie 中选择账号密码登录或手动会话导入。

## 手动安装或自定义 Magpie 路径

在解压目录打开 PowerShell。如果 `magpie` 已在 PATH 中：

```powershell
magpie plugin add (Get-Location).Path
```

如果自动安装脚本找不到 Magpie，可以显式指定你电脑上的 `magpie.com` 路径：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -MagpiePath "E:\Apps\magpie\magpie.com"
```

此处的 `E:\Apps` 是示例，请替换为目标电脑的实际位置。脚本会优先检查 PATH，其次检查当前用户和 Program Files 下的常见安装目录，没有写死开发电脑路径。

## macOS / Linux

提供方使用相同源码，无需 Windows 安装脚本。在解压目录的终端执行：

```sh
magpie plugin add "$PWD"
```

随后在系统默认的 Chrome / Edge 加载 `browser-extension`，并从 Magpie 发起登录。打开浏览器分别使用系统的 `open` / `xdg-open`。源码及打开方式有模拟测试，尚未在真实 macOS / Linux 电脑完成联调；Windows 安装流程在本机隔离配置中验证。

## 账号和计费

- 分发包不包含原电脑的登录会话、Cookie、API Key、用户配置或任务记录。每台电脑需要自行登录，不要复制 `plugin-auth.json`。
- 正常使用由 Magpie 自带的 Bun 执行，不必另装 Node.js。下面的诊断和测试命令需要 Node.js 22+。
- 不走普通章鱼 API Key 生图接口。社区计费仍由原站决定：福利积分优先，福利不足时可能使用永久积分，而永久积分对应 API 余额；当前没有确认到服务端“只扣福利”的锁定开关。
- 发布前的测试使用模拟账号和模拟社区响应，未验证真实出图或实际扣费；不能把离线测试视为真实账号授权成功。

## 升级与卸载

升级时退出 Magpie，用新版包覆盖原安装目录，重新运行 `install.cmd`，然后打开 Magpie。若 `browser-extension` 有更新，在浏览器扩展管理页刷新该扩展；仅更新提供方代码时无需刷新扩展。更换安装目录后应重新注册插件并更新浏览器扩展的加载位置，不要同时保留两份启用的登录连接扩展。

卸载时先在 Magpie 中选回其他生图模型，再在插件页移除此本地插件，并在浏览器中移除“章鱼社区 → Magpie 登录连接”。退出社区提供方登录可移除 Magpie 保存的该账号会话。插件仍注册时不要直接删除源码目录。

## 可选检查

在解压目录运行以下命令：

```powershell
node --test test/adapter.test.mjs test/browser-login.test.mjs
node scripts/check-browser.mjs
node scripts/diagnose.mjs
```

前两项仅使用模拟会话；`diagnose.mjs` 在目标电脑已登录后读取会话、钱包和模型，不提交生图。旧版模型协议可能调用模型准备接口。ZIP 旁的 `.sha256.txt` 可用来检查传输前后文件是否一致。
