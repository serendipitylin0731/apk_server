# APK Preview

<img src="media/icon.png" alt="APK Preview 插件图标" width="96" height="96">

在 VS Code 中加载、安装并交互预览 APK。首次使用自动下载独立 Android 运行环境，无需提前安装 Android Studio、Java、SDK、真机或云服务。

## 安装与使用

1. 从 [GitHub Release](https://github.com/serendipitylin0731/apk_server/releases/latest) 下载 `.vsix` 安装包，在 VS Code **1.140 或更高版本**的扩展面板菜单中选择 **从 VSIX 安装…** 进行安装。
2. 打开一个工作区文件夹，点击资源管理器中的 `.apk` 文件，进入 **APK 安装预览**。也可以右键 APK，选择 **APK Preview: 选择 APK 预览**。
3. 点击 **加载预览**。本地文件会流式复制到工作区根目录的 `.apk_server/cache/`；URL 来源会下载到这里。页面和 VS Code 通知均显示进度，可以取消。
4. 首次使用会显示 Google 官方运行环境的下载体积、保存位置和许可。阅读并同意后，插件自动准备一次运行环境，所有项目共用；已有旧工作区环境时优先复制 SDK，无需再次下载。随后创建 Android 虚拟设备、安装并启动 APK。
5. 点击 **手机竖屏 / 平板横屏** 切换；在画面上点击、拖动滑动，使用下方返回、主屏、最近应用按键。文字框暂支持英文、数字及半角符号。
6. 通过 **选择本地 APK**、**从 URL 下载** 或 **最近使用** 切换其他版本。最近列表点击后自动加载，缓存命中时跳过下载，并复用已启动的 Android 进程。**重新下载并加载** 可以更新内容发生变化的 URL。

如果其他扩展接管了 APK 文件，使用 VS Code 的 **重新打开编辑器的方式… → APK 安装预览**。

## 运行环境

运行环境只需准备一次，默认位于 VS Code 插件全局持久目录中的 `runtime/`，所有工作区共享。重启 VS Code、切换项目、升级插件时会检查本地完整缓存并直接复用，不请求官方仓库；只有首次准备、新选 Android API 或缓存必要文件丢失时才需要下载。可通过 `apkPreview.runtimeDirectory` 指定其他磁盘的绝对目录，例如 Windows 的 `E:\apk_server\runtime`。

Windows 未手动指定目录、且插件全局目录位于 C 盘时，如果已有 `E:\apk_server` 文件夹，会优先使用 `E:\apk_server\runtime`，避免将现有 E 盘环境复制到 C 盘。

升级时优先将当前工作区旧 `.apk_server/runtime/` 中完整的 SDK 复制到共享目录，保留原文件。旧设备数据与快照不在使用中迁移，新共享设备第一次仍需开机和安装应用。设备初始化失败会保留已准备的 SDK，重试不会因此重新下载。

所有需要下载的运行时依赖均来自 `dl.google.com` 的 Android 官方仓库，不使用收费云服务，也不上传 APK。采用插件独立的 AVD 和 ADB 服务端口，不安装到已有模拟器或手机。共享设备由跨进程锁保护，另一个窗口使用时会等待。关闭预览页或停用插件时关闭它创建的 Android 进程；Linux 硬件模式默认先保存设备快照，供下次恢复。

Linux 原生工具使用插件自带的进程级禁转储保护，避免 WSL 将大型模拟器内存转储写入宿主 C 盘；临时目录也设置在运行环境内。保护库不需要用户安装编译器，不修改全局内核或 WSL 配置。WSL 和 Windows 的系统交换文件仍由系统设置管理。

- 支持的目标平台：Windows 10 / 11 x64、Linux x64、macOS Intel 和 Apple Silicon。Windows 与 Linux 纳入自动回归和打包检查；macOS 尚未进行实机验收。
- 默认 Android 15 / API 35、Google APIs 镜像；可以在设置中调整 API。API 过低或 CPU ABI 不匹配的 APK 会返回 Android 的实际安装错误。
- 首次下载通常为数 GiB，以页面显示的官方仓库大小为准；共享运行环境所在磁盘至少预留 10 GiB 空间，建议主机有 8 GiB 或以上内存。Android 镜像和虚拟设备位于插件共享运行环境目录，不占用 5 个 APK 的名额。
- `auto` 模式先检查 KVM / WHPX / Hypervisor.Framework；不可用时自动尝试 Android Emulator 的纯软件模式。纯软件模式是上游非正式支持的慢速模式，首次启动可能需要很久，部分主机或镜像可能无法启动。插件无法保证任意电脑均能运行任意 APK。
- 默认自动检测加速，也允许未开启虚拟化时尝试软件模式。`auto` 会读取检查器的实际状态；若检查通过但启动报告虚拟化不可用，会先终止失败进程、清理其独立 ADB，再自动尝试软件兼容模式。取消操作不会触发重试；明确选择 `hardware` 时保留硬件错误。
- Windows 使用本机的硬件虚拟化接口，与 Linux 的 KVM 权限无关。插件不要求用户执行 Linux 权限命令，也不自动修改 BIOS、Hyper-V、WHPX 或系统权限。没有可用加速时尝试软件兼容模式，页面显示实际运行方式。软件兼容模式属于上游实验能力，不能保证所有 CPU 与系统组合都可启动。
- 纯软件模式继续使用冷启动：本机 Android 15 首次系统开机及屏幕准备约 5 分 15 秒，随后还需安装和启动应用；旧版首次系统启动约 10 分钟。软件模式的安装、版本切换和截图仍显著慢于 KVM，首次下载与开机期间应保持预览页打开。
- Linux 硬件模式默认启用 Quick Boot：首次仍需开机，关闭预览后保存快照，再次打开时恢复。快照位于运行环境目录，不计入 5 个 APK 的名额。系统镜像、模拟器或设备配置变化可能导致快照失效，失效后会重新开机；恢复失败会清理本次进程后尝试冷启动。可关闭 `apkPreview.quickBoot` 始终冷启动。
- Linux 的硬件与软件模式使用独立设备数据，避免混用不同 CPU 执行方式生成的缓存。Android 15 软件模式准备独立启动副本、减少首次批量编译，并按需执行代码；官方镜像原文件保留。其他 Android API 使用原有编译策略。
- 加载时对比缓存 APK 与设备中已安装 APK 的 SHA-256：内容相同则直接打开应用并复用仍在运行的进程；内容变化、应用未安装或校验失败时执行安装。同一运行会话内重复选择相同屏幕模式时跳过重复设置。
- Linux Android 15 / API Demos 的本机参考测试：KVM 快照恢复至可交互页面约 22 秒，同页重复打开相同 APK 约 0.15 秒，签名变化的版本切换约 2.6–3.7 秒，均不包含运行环境下载。详细过程及软件模式结果见 [Linux 启动优化](docs/linux-startup.md)。
- Windows 原生 x64 已完成自动下载、APK 安装、触控和两种尺寸预览的真实验证，WHPX 模式首次应用就绪约 59 秒。强制关闭加速时，本机测试的 Google 模拟器 37.3.10 和 35.6.11 均发生原生崩溃；因此 Windows 纯软件回退仅作为实验尝试，尚不能承诺未开启虚拟化的 Windows 主机可用。插件会报告实际失败，不会将这种情况标记为预览成功。
- 使用连续 PNG 截图显示真实 Android 画面，默认每次截图完成后等待 500 ms；适用于界面和版本检查，不适合视频、游戏或流畅度评估。受保护的窗口可能无法截图。
- 手机为 720×1280、320 dpi；平板为 1200×1920、240 dpi 并旋转横屏，短边 800 dp，可触发 Android 平板布局。应用声明固定方向或不提供平板布局时，遵循应用实际行为。
- 同包名降级或签名不同导致 Android 拒绝覆盖时，会在**插件自己的虚拟设备中**卸载该应用后重新安装，该应用的预览数据会清空。
- VS Code Remote / SSH / WSL 下运行环境下载并运行在扩展宿主所在机器，画面通过 VS Code 通道传输。虚拟工作区、浏览器版 VS Code、不受信任的工作区不支持运行。

## 缓存规则

缓存目录为 APK 所属工作区根目录的 `.apk_server/cache/`。未打开工作区时，本地 APK 使用其所在目录；URL 下载必须先打开一个本地文件夹。多根工作区优先使用 APK 所属根目录。

- 每个工作区最多保留 **5 个完整 APK 缓存**；开始第 6 个下载之前先删除 `lastAccess` 最小的缓存。
- 每次加载缓存都更新访问时间，重新打开 VS Code 后仍保留顺序。
- 本地源文件大小、修改时间或变更时间变化时替换旧缓存；每次命中缓存都校验 SHA-256，损坏时重新获取。
- 流式写入 `.part` 文件，完整传输并验证 APK ZIP 中的 `AndroidManifest.xml` 后才提交；失败或取消会清理临时文件。Android 安装器进一步验证 APK 的签名和可安装性。
- 缓存使用跨进程文件锁、原子索引和启动恢复，避免多个窗口同时下载时超出名额。运行环境另有安装锁。
- URL 缓存不自动探测服务端变化；同 URL 有新版时使用 **重新下载并加载**。带签名的 URL 会保存在本地索引中，请不要把 `.apk_server` 提交到 Git。

`.apk_server/` 已在本仓库的 `.gitignore` 中排除。在其他工作区使用时，建议也加入该规则。移除工作区中的 `.apk_server/` 可以删除 APK、Android 镜像和虚拟设备；下次使用会重新下载。

## 设置

| 设置 | 默认 | 用途 |
| --- | --- | --- |
| `apkPreview.quickBoot` | `true` | Linux 硬件模式保存和恢复设备快照；纯软件模式、Windows 当前使用冷启动 |
| `apkPreview.runtimeDirectory` | 留空 | 插件共享运行环境的绝对目录；默认使用插件全局持久目录，所有项目共用 |
| `apkPreview.acceleration` | `auto` | `auto` 自动选择，`software` 强制软件运行，`hardware` 强制硬件加速 |
| `apkPreview.bootTimeoutSeconds` | `900` | Android 启动等待秒数 |
| `apkPreview.frameIntervalMs` | `500` | 每帧截图完成后的等待时间 |
| `apkPreview.androidApi` | `35` | 系统 API，支持 30 / 33 / 34 / 35 / 36，切换后需要新的运行环境 |

遇到下载或启动失败，执行 **APK Preview: 查看运行日志**，检查 Google 官方仓库连接、主机运行库、磁盘空间和 Android 安装错误。下载可以取消后重试，不会把半成品当成有效缓存。

## 开发与验证

```bash
npm ci
npm run check
npm test
npm run package
```

也可以在本仓库按 `F5` 启动扩展开发宿主，再选取一个真实 APK。

自动化测试覆盖 LRU 淘汰、并行访问、缓存损坏与源文件更新、HTTP 重定向与错误、未知长度进度、取消、校验和、Windows 安装包选择、自动准备运行环境、ZIP 解压与路径安全、加速检查失败与启动失败的受控回退、快照恢复失败后的冷启动、安装内容校验与重复安装跳过、软件启动副本完整性，以及 Android 命令的超时、取消和进程清理。下载测试使用受控 HTTP 响应和小型 ZIP 样本，不代表真实系统镜像启动验收。

CI 在 Windows 与 Linux 上执行检查、测试和打包；发布工作流先通过 Windows 检查，再验证并上传版本化 VSIX。实际使用插件不需要单独安装 Node.js；开发和测试命令由维护者使用。

实机验收时，应测试：首次无 SDK 加载 → 下载与自动启动 → 点击和滑动 → 切换平板 → 切换同包名高低版本 → 访问旧缓存后加载第 6 个 APK → 重启 VS Code 检查 LRU → 关闭页面检查进程退出。

## 版本与 GitHub Release

仓库：[serendipitylin0731/apk_server](https://github.com/serendipitylin0731/apk_server)。安装包和 SHA-256 校验文件只保存在 [GitHub Release](https://github.com/serendipitylin0731/apk_server/releases)，格式为 `apk-preview-<版本>.vsix`。项目根目录的 `release/` 仅用于本地打包，整个目录被 Git 忽略，不纳入源码版本管理。

首版为 `0.1.0`。之后根据更新规模选择：

| 更新范围 | 命令 | 例如 |
| --- | --- | --- |
| 修复问题、细节调整 | `npm run release:version -- patch` | `0.1.0 → 0.1.1` |
| 新增兼容功能 | `npm run release:version -- minor` | `0.1.0 → 0.2.0` |
| 破坏兼容或重大重构 | `npm run release:version -- major` | `0.1.0 → 1.0.0` |

先将更新内容写入 `CHANGELOG.md` 的 `[Unreleased]` 下，再运行相应命令。脚本会同步 `package.json`、锁文件及发布记录。测试和打包通过后提交源码，再推送版本标签；本地安装包不会被提交：

```bash
npm run check
npm test
npm run package
RELEASE_VERSION=$(node -p "require('./package.json').version")
git add .
git commit -m "Release ${RELEASE_VERSION}"
git tag "v${RELEASE_VERSION}"
git push origin main
git push origin "v${RELEASE_VERSION}"
```

`.github/workflows/release.yml` 将验证版本、测试，直接从标签源码打包并将本次生成的 VSIX 和 SHA-256 上传到对应 GitHub Release；不从 Git 仓库读取安装包。普通 CI 只验证构建，不上传安装包附件。发布使用 GitHub Actions 自带的 `GITHUB_TOKEN`，不需要额外保存发布密钥。GitHub Actions 必须在仓库中启用。当前开发环境能否直接推送和发布取决于其 GitHub 网络连接及仓库写权限。

官方实现依据：[VS Code Custom Editor API](https://code.visualstudio.com/api/extension-guides/custom-editors)、[ADB](https://developer.android.com/tools/adb)、[Android Emulator 命令行](https://developer.android.com/studio/run/emulator-commandline)、[Android 虚拟化与图形加速](https://developer.android.com/studio/run/emulator-acceleration)。
