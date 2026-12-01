# 章鱼社区积分适配器

Magpie 的第三方社区适配器，非 Magpie 或章鱼官方项目。当前为实验性版本：55 项模拟测试通过，已完成本机隔离安装检查，真实出图和实际扣费仍待验证。

下载安装包请查看本仓库的 Releases；首次公开发布步骤见 [PUBLISHING.zh-CN.md](PUBLISHING.zh-CN.md)。

一个无第三方依赖的 Magpie / OpenCode 提供方插件。把标准图片生成、参考图编辑请求转换为 `www.zhangyuapi.com` 社区创作请求，使用社区账号会话和 CSRF 校验，不使用现有的章鱼 API Key。

**计费规则：社区优先使用福利积分，福利不足仍可能使用永久积分；永久积分对应 API 余额。当前没有验证到服务端“只扣福利、绝不扣余额”的选项，因此本插件不宣称能强制福利专用。** 默认提交前要求至少 1 福利积分，可提高预检阈值；这不是一次生成费用的上限。

## 安装与登录

此插件可以独立复制到其他电脑。0.3.4 发行包包含提供方、浏览器登录扩展和 Windows 安装入口，详见 `INSTALL.zh-CN.md`。将完整解压目录长期保留，然后双击 `install.cmd`；每台电脑自行登录。分发包不包含账号会话、密钥、用户配置或任务记录。

正常使用只需要支持本地提供方插件的 Magpie；插件由 Magpie 自带的 Bun 执行，不需要运行常驻本地服务器，也不需要安装 npm 依赖。可选的 Node 诊断和测试命令需要 Node.js 22+。

```powershell
# 在解压后的插件目录打开 PowerShell
magpie plugin add (Get-Location).Path
magpie plugin login zhangyu-community oauth
```

也可在 Magpie 的“章鱼社区积分”提供方点击登录，选择第一项“浏览器登录章鱼社区（推荐）”。**0.3.0 起通过系统 URL 打开方式进入默认浏览器的普通标签页，沿用原有登录状态。Windows 使用 `UseShellExecute`，不固定选择 Edge/Chrome，不创建独立资料目录、不启动调试端口，也不关闭你的标签页。** 如果默认浏览器是 Chrome，就会交给日常使用的 Chrome 打开；新标签页还是新窗口由浏览器自身处理。

### 首次加载配套扩展

当前适配器没有经验证的站点 OAuth 回调，因此普通标签页通过配套扩展回传社区会话。不是打开网页就已经完成插件登录。扩展仅申请章鱼社区站点和本机回传地址的访问权限，需要本人首次手动加载：

1. 在 Chrome 打开 `chrome://extensions/`（Edge 为 `edge://extensions/`），开启“开发者模式”。
2. 点击“加载已解压的扩展程序”，选择解压目录中的 `browser-extension` 文件夹。
3. 回到 Magpie 重新发起浏览器登录。章鱼原站右上角会出现“连接本机 Magpie”，点击“授权连接”。若尚未登录，在此标签页完成登录、验证码和两步验证即可。

如果能进入社区但完全没有“连接本机 Magpie”提示，先确认扩展已加载在当前 Chrome 配置中并启用。仅安装 Magpie 提供方不会自动安装浏览器扩展。0.3.1 已修复 Magpie 备用链接遗漏单次回传参数的问题；扩展连接本机失败时也会显示错误和“重试连接”，不再静默消失。升级后在扩展管理页重新加载扩展，并从 Magpie 重新发起登录，旧社区标签页本身不会产生新的连接请求。完成后手动回 Magpie 查看结果，此实现不会自动切回 Magpie 窗口。

0.3.2 针对“授权连接没反应”补齐根域与 `www` 主机的 Cookie 权限，过滤空 Cookie，增加可见进度及分阶段错误码，并把社区校验限制在扩展回传超时之前。升级时刷新已安装扩展、允许其章鱼站点访问权限，重启 Magpie 后发起新登录；新页面标题应为“连接本机 Magpie · 0.3.2”。真实账号登录尚未验证成功，不能把模拟测试通过视为真实授权完成。

0.3.3 修复 `SESSION_INCOMPLETE / HTTP 401`：旧适配器在已经识别出账号后，仍强制要求 `csrfToken`。2026-12-01 直接读取原站公开会话接口和前端确认，`authentication: "zhangyu"` 的账号会话允许不返回该字段，前端仅在 token 存在时发送校验头。适配器现在接受这一已知模式，仍由服务端 `/api/session` 验证身份，并检查与授权标签页的账号一致；其他无 token 的未知协议继续拒绝。此次只更新 Magpie 端，浏览器扩展保持 0.3.2，无需重新安装或刷新扩展。重启 Magpie 后取消旧请求并重新登录即可验证。此处 401 为旧适配器自己产生，不代表原站实际返回了 401。

已登录社区时无需再次输入密码。授权只针对本次标签页，有效期 10 分钟。扩展只在有待连接请求并且本人点过授权后读取该标签页所在 Cookie 存储中的章鱼社区 API Cookie，通过仅监听 `127.0.0.1` 的随机端口和单次随机凭据交给插件。插件再调用原站 `/api/session` 校验会话和账号一致性；成功、取消或超时后关闭本机监听。扩展不保存 Cookie，不读取表单密码，不扫描浏览器资料文件或其他站点 Cookie。

配套扩展面向支持 Manifest V3 的 Chrome/Edge 等浏览器；尚未完成真实浏览器扩展联调。其他默认浏览器仍会由系统正常打开，但可能无法加载此扩展，此时请使用账号密码登录或会话导入。插件不会替你修改默认浏览器或自动安装扩展。此方式借用 Magpie 的浏览器登录接口承载会话导入，并非宣称章鱼提供了第三方 OAuth 授权服务。

第二项“使用社区账号登录”保留原来的用户名、密码及可选两步验证码输入方式；也可执行 `magpie plugin login zhangyu-community api`。插件不保存所输入的密码。Magpie 保存的是登录 Cookie，放在它管理的 `plugin-auth.json` 中。不会读取或复用其他提供方的 API Key。

第三项“导入已登录的社区会话”供浏览器受系统策略限制等情况使用。浏览器开发者工具 → Network → 同站点的 `/api/session` 请求 → Request Headers，复制 `Cookie` 字段值，粘贴到插件的保密输入框。仅复制 `www.zhangyuapi.com` 的 Cookie；不要发到聊天、日志或截图中。若浏览器没有这个请求，刷新创作站页面。插件会通过 `/api/session` 验证会话，不会绕过登录或验证步骤。

登录后只列出当前社区账号和模型分组实际提供的图片模型，不预填未验证的模型。去 Settings → Models → Images → Image generation，选择 `zhangyu-community/模型ID`。

也可运行以下命令：登录成功且实际列表中存在模型后才会设置默认值，优先选择社区的 `gpt-image-2.5`。不会发起测试生图。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\登录并设为默认.ps1
```

## 只读诊断

```powershell
node scripts/diagnose.mjs
```

显示登录状态、福利/永久积分、协议版本、分组和图片模型。不会向 `/api/creation/generate` 发送请求。旧版分组协议可能调用社区模型准备接口建立分组令牌，与网页行为相同，不提交图片生成。

账号密码和验证码需要本人在登录窗口输入；未完成登录时，只读诊断返回 `authenticated: false`，退出码为 2。

可运行 `node scripts/check-browser.mjs` 检查本机回传连接。它使用内存中的模拟会话测试本地 HTTP 回传，不启动浏览器、不读取社区账号、不提交生图。真实普通标签页与扩展联调须在本人加载扩展后进行。

## 生成与改图

在 Magpie 生图工具的 `model` 参数中选择真实列出的 `zhangyu-community/模型ID`，或将它设为默认。支持提示词、图片数量、精确尺寸、比例、1K/2K/4K 分辨率、质量/背景/格式选项，以及 JSON 图片引用或 multipart 上传参考图。参数会转换成社区字段（如 `imageBackground`、`imageOutputFormat`）；兼容性仍取决于社区模型。暂不支持视频、遮罩编辑、客户端图片流。社区当前参数协议没有 `complexity` / `moderation` 字段，明确传入时会拒绝提交，避免静默忽略。

标准图像接口会通过插件的 `fetch` 转换到社区的 `/api/creation/generate`；结果转成标准 `b64_json`。支持社区当前 V1 分组令牌协议、V2 分组协议、JSON 及 SSE 返回和异步任务查询。

插件不会调用普通章鱼 `/v1/images/*` 付费 API，也不会自行在失败时切换 API Key 提供方。请直接选择此提供方，不要把它放进带付费渠道的自动回退路由组。社区服务端仍按照它自己的积分钱包规则扣费。

## 请求恢复与防重复扣费

每次生图最多提交一次 POST。请求编号在提交前写入 Magpie 配置目录下的 `zhangyu-community/requests/`；只保存任务元数据，不保存提示词、图片、密码和 Cookie。遇到提交超时只查询原编号，不重新提交。生成成功但下载失败也可恢复下载。

错误中的 `request_id` 可用来恢复：

```powershell
node scripts/diagnose.mjs --resume <错误中的任务UUID> --output "..\社区图片"
```

这条命令只查询和下载已有任务，不新建生成任务。文件已存在时不会覆盖。多账号可加 `--account zhangyu-community#账号标识`；任务账号不匹配时拒绝恢复。

## 插件选项

通过 `magpie plugin options <插件标识> '<JSON>'` 或 Magpie 的插件选项修改。支持：

| 选项 | 默认值 | 含义 |
|---|---|---|
| `group` | 账号所选分组，或 auto | 社区分组 ID，必须在账号列表中 |
| `requireWelfarePoints` | true | 福利积分低于阈值时停止提交 |
| `minimumWelfarePoints` | `"1"` | 预检福利积分阈值；最多六位小数 |
| `maxImages` | 4 | 单次图片数量上限，可设 1–16 |
| `timeoutMs` | 1800000 | 整次生成等待上限，30000–1800000 毫秒 |
| `pollIntervalMs` | 3000 | 任务查询间隔，1000–60000 毫秒 |

关闭福利积分预检会允许社区在没有福利积分时处理请求。预检只代表读取时的余额，不能锁定服务端扣费来源，也不能避免同时在其他页面消费带来的变化。

## 验证与卸载

```powershell
node --test test/*.test.mjs
```

测试使用本地模拟社区服务，不真实生图、不花积分或余额。测试涵盖登录、CSRF、Cookie 作用域、模型协议、图像请求、SSE/轮询、超时恢复和失败停止。

卸载时先把 `imageGen` 设置回其他已配置的模型，然后执行 `magpie plugin rm`，按 CLI 提示选择本插件。也可在 Magpie 插件页面卸载。账号会话由 Magpie 的提供方退出登录操作移除。

## 实现依据与限制

对接依据：2026-12-01 检查到的章鱼社区公开前端请求契约、Magpie 官方插件文档和 `internal/gateway/draw.go` 的插件图像路由。社区接口不是已确认的稳定公开 API；网站升级、登录风控或协议变化可能要求调整。接口出现未知协议或状态时停止，不猜测重发。

- 章鱼社区：https://www.zhangyuapi.com/create
- 章鱼钱包：https://zhangyuapi.com/profile
- Magpie 插件：https://usemagpie.ai/docs/plugins
- Magpie 源码：https://github.com/yetone/magpie

本项目完成离线模拟和插件加载验证后仍需账号登录；未实际提交扣费生图时，不能视为已验证真实出图或实际扣费来源。
