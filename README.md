# APK Preview

<img src="media/icon.png" alt="APK Preview 插件图标" width="96" height="96">

在 VS Code 中安装、运行并操作 APK，检查应用界面、手机 / 平板布局，以及不同版本的实际效果。无需预装 Android Studio、SDK、Java，也不需要真机或云服务。

## 安装与上手

需要 **VS Code 1.140+**，建议至少 **8 GiB 内存**，运行环境所在磁盘预留 **10 GiB 空间**。全新安装所需的 Android 组件下载量为数 GiB。

1. 下载 [最新版本](https://github.com/serendipitylin0731/apk_server/releases/latest) 的 `.vsix` 文件，在 VS Code 扩展面板菜单中选择 **从 VSIX 安装…**。[历史版本在这里](https://github.com/serendipitylin0731/apk_server/releases)。
2. 插件首次激活就会检查本机 SDK 和插件缓存。工具和所选 API 的 Google APIs 镜像齐全时直接使用。缺少组件时，按提示选择下载目录、同意 Android 许可，插件随即从 Google 下载缺少的部分，并显示可取消的进度。即使尚未打开 APK 也会开始准备。
3. 用 VS Code 打开项目文件夹，点击 `.apk` 文件并选择 **加载预览**。插件会同时启动模拟器和缓存 APK，随后安装并显示应用画面。如果环境还在准备，预览会等待同一个任务。
4. 点击 **手机竖屏 / 平板横屏** 切换设备。画面随编辑器尺寸调整，也可以点 **放大预览** 收起侧栏，点 **还原布局** 返回。
5. 直接在应用画面上点击、拖动或长按。鼠标停在要浏览的列表上即可用滚轮或触控板滚动。点击应用的输入框即可用电脑键盘打字、用中文输入法选词或粘贴文字。方向键可移动光标，按 Tab 可将焦点移出画面。
6. 用 **选择本地 APK**、**从 URL 下载** 或 **最近使用** 切换安装包。相同 URL 的内容更新后，点击 **重新下载并加载**。

APK 被其他编辑器打开时，选择 **重新打开编辑器的方式… → APK 安装预览**。取消准备后，可在命令面板执行 **APK Preview: 准备 Android 运行环境**。加载失败可执行 **APK Preview: 查看运行日志**。

### 在共享 WSL 中预览

点击 **加载预览** 时，WSL 需要启用 systemd 用户服务和 cgroup v2 内存控制，并有至少 **6 GiB 当前可用内存**。其中模拟器及其子进程最多使用 **4 GiB**，不能使用交换空间。同一 WSL 用户一次只能运行一个插件模拟器。

运行中若有效可用内存低于 **1.5 GiB**，或系统出现持续内存阻塞，插件会结束本次预览。保护不可用、已有模拟器或内存不足时，预览页会显示原因。等其他任务完成后可以手动重新加载。如果出现快照恢复后持续无画面的提示，可关闭 `apkPreview.quickBoot` 后手动加载。

## 设置

在 VS Code 设置中搜索 `apkPreview`。

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `apkPreview.runtimeDirectory` | 留空 | 缺少组件时选择目录并跨项目记住；也可预先填写下载目录的绝对路径 |
| `apkPreview.acceleration` | `auto` | 自动检测加速；`hardware` 强制硬件加速，`software` 使用实验性纯软件模式 |
| `apkPreview.quickBoot` | `true` | Linux 硬件模式保存和恢复快照。持续截图失败时自动改用冷启动，WSL 需手动重试 |
| `apkPreview.androidApi` | `35` | Android 系统 API，支持 `30 / 33 / 34 / 35 / 36`；首次选用其他 API 需准备对应环境 |
| `apkPreview.bootTimeoutSeconds` | `900` | 等待 Android 开机的最长时间，单位：秒 |
| `apkPreview.frameIntervalMs` | `500` | 空闲时两次截图之间的等待时间（毫秒），触控后会立即刷新 |

例如，Windows 用户可在用户 `settings.json` 中指定 E 盘：

```json
{
  "apkPreview.runtimeDirectory": "E:\\apk_server\\runtime"
}
```

## 运行方式与文件存放

插件在本机启动独立的 **Android 模拟器**，将 APK 安装到虚拟设备。Linux 硬件加速的手机预览通过本机模拟器持续接收画面并直接发送触控，WSL 恢复快照后也可使用。其他模式通过 ADB 传送画面和输入。中文输入组件随 VSIX 提供，首帧显示后在虚拟设备内准备，连续选词时复用。Remote / SSH / WSL 模式下，运行环境位于扩展宿主所在机器。

| 内容 | 存放位置与规则 |
| --- | --- |
| APK 缓存 | 工作区的 `.apk_server/cache/`，最多 **5 个完整 APK**；加载第 6 个前清理最久未访问的缓存 |
| Android 环境 | 下载和设备数据使用选定的共享目录。完整系统 SDK 原地复用，设备数据在插件持久目录或设置的目录，跨项目、重启和升级复用 |

将 `.apk_server/` 加入项目的 `.gitignore`，避免提交安装包缓存。

插件会检查打开的工作区中的旧缓存、`ANDROID_HOME`、`ANDROID_SDK_ROOT`、常见 SDK 安装目录和 PATH 中的 SDK 工具目录。旧缓存会迁入共享目录。相同 APK 可复用已运行的应用；切换版本若因签名或降级限制需要重装，会清空该应用在虚拟设备中的数据。APK 在本机运行，不会上传到云端。

支持目标平台为 **Linux x64、Windows 10 / 11 x64、macOS Intel / Apple Silicon**；macOS 尚未实机验收。Linux 和 Windows 的硬件加速模式已验证；纯软件模式启动可能需要数分钟，Windows 无硬件加速时仍属实验支持。运行环境已下载后，打开预览仍需要 Android 开机时间。
