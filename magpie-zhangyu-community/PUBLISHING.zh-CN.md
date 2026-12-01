# 第一次发布到 GitHub

本项目建议仓库名为 `magpie-zhangyu-community`。仓库保存源码；Releases 用于提供已经打好的 ZIP 安装包。当前项目为第三方实验性适配器，不是 Magpie 或章鱼官方插件。

## 1. 创建公开仓库

登录自己的 GitHub 账号，打开 https://github.com/new 。没有账号时先完成注册。

- Owner：自己的账号。
- Repository name：`magpie-zhangyu-community`。
- Description：`Magpie 章鱼社区积分生图适配器，含浏览器登录连接扩展。`
- Visibility：Public。
- README、.gitignore、License：都不在网页上自动生成，本地文件已经准备好。

点击 Create repository。

## 2. 上传源码

在空仓库页面点击 uploading an existing file；也可以使用 Add file → Upload files。

打开准备好的 `magpie-zhangyu-community` 发布文件夹，进入后选择里面的全部文件和子文件夹，拖到上传区。保持 `README.md`、`package.json`、`index.mjs` 直接位于仓库根目录。不要把外层的 `magpie-zhangyu-community` 文件夹整体再套一层。

本目录已排除开发缓存、用户配置、登录会话和日志。网页上传时仍以选中的文件为准，因此请使用这份整理好的目录。若 `.gitignore` 没有随拖拽加入，可单独选择它上传。

提交说明可以填写：

```text
Initial release: Zhangyu community adapter v0.3.4
```

将文件提交到默认分支，通常为 `main`。如果网页先显示 Commit changes...，点击后在弹窗中确认；如果选择了新分支，则需要继续创建并合并 Pull request 才会出现在默认分支。

上传完成后，确认仓库首页展示项目说明，根目录存在 `package.json`、`index.mjs`、`src`、`browser-extension`、`scripts`、`LICENSE` 和安装说明。

## 3. 上传安装包到 Releases

从仓库首页右侧进入 Releases，选择创建新发行版（Draft a new release / Create a new release）。

- Tag：输入 `v0.3.4`，创建该标签。
- Target：选择已上传源码的默认分支。
- Release title：`v0.3.4 — 首个公开预览版`。
- Release notes：可填写下面的文字。
- 附件：添加已经生成的 `opencode-zhangyu-community-auth-0.3.4.zip` 以及旁边的 `.zip.sha256.txt`。
- 建议勾选 This is a pre-release，真实出图与扣费仍待验证。

```text
首次公开预览：提供 Magpie 章鱼社区积分提供方、Chrome/Edge 登录连接扩展和 Windows 安装入口。

安装：下载 ZIP，完整解压到长期保留的目录，运行 install.cmd；在默认浏览器加载 browser-extension，再在 Magpie 中登录。

已完成 55 项模拟测试，以及本机独立目录和隔离配置下的安装、加载检查。尚未完成其他真实电脑和真实出图/扣费验证。

每台电脑独立登录。社区福利积分优先，福利不足时仍可能使用永久积分；本插件不保证福利专用。
```

确认内容后点击 Publish release。首次发布也可以先 Save draft，检查后再公开。

## 4. 分享与后续维护

分享仓库主页即可，用户可以阅读 README 并进入 Releases 下载安装包。发布以后，Issues 可收集问题，后续版本继续上传对应的版本标签和安装包。

不要上传账号 Cookie、API Key、`.env`、`plugin-auth.json` 或整个 Magpie 用户配置目录。当前分发包和准备的发布目录不包含这些数据。以后修改源码时，先运行测试，再提交和打包。

GitHub 官方步骤：

- https://docs.github.com/en/repositories/creating-and-managing-repositories/creating-a-new-repository
- https://docs.github.com/en/repositories/working-with-files/managing-files/adding-a-file-to-a-repository
- https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository
