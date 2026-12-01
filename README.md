# APK Preview

<img src="media/icon.png" alt="APK Preview 插件图标" width="96" height="96">

在 VS Code 中安装、运行并操作 APK，检查应用界面、手机 / 平板布局，以及不同版本的实际效果。无需预装 Android Studio、SDK、Java，也不需要真机或云服务。

## 安装与上手

需要 **VS Code 1.140+**，建议至少 **8 GiB 内存**，运行环境所在磁盘预留 **10 GiB 空间**。首次准备需从 Google 官方仓库下载数 GiB 的 Android 环境，之后所有项目共用，重启或升级插件后继续复用。

1. 下载 [最新版本](https://github.com/serendipitylin0731/apk_server/releases/latest) 的 `.vsix` 文件，在 VS Code 扩展面板菜单中选择 **从 VSIX 安装…**。[历史版本在这里](https://github.com/serendipitylin0731/apk_server/releases)。
2. 用 VS Code 打开项目文件夹，点击一个 `.apk` 文件，进入 **APK 安装预览**。需要指定运行环境存放磁盘时，先设置下方的 `apkPreview.runtimeDirectory`。
3. 点击 **加载预览**。首次按提示阅读并同意 Android 许可，插件自动准备环境、安装 APK 并显示运行画面；下载有进度，也可以取消。
4. 在画面上点击、拖动，或使用 **返回 / 主屏 / 最近应用** 按钮；通过 **手机竖屏 / 平板横屏** 切换预览尺寸。文字输入支持英文、数字和半角符号。
5. 用 **选择本地 APK**、**从 URL 下载** 或 **最近使用** 切换安装包。相同 URL 的内容更新后，点击 **重新下载并加载**。

APK 被其他编辑器打开时，选择 **重新打开编辑器的方式… → APK 安装预览**。加载失败可在命令面板执行 **APK Preview: 查看运行日志**。

## 设置

在 VS Code 设置中搜索 `apkPreview`。通常保留默认值即可；运行环境目录建议在首次加载前确定。

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `apkPreview.runtimeDirectory` | 自动选择 | 共享运行环境的绝对目录，留空使用插件持久存储；可指定其他磁盘 |
| `apkPreview.acceleration` | `auto` | 自动检测加速；`hardware` 强制硬件加速，`software` 使用实验性纯软件模式 |
| `apkPreview.quickBoot` | `true` | Linux 硬件模式保存 / 恢复快照；Windows 和纯软件模式使用冷启动 |
| `apkPreview.androidApi` | `35` | Android 系统 API，支持 `30 / 33 / 34 / 35 / 36`；首次选用其他 API 需准备对应环境 |
| `apkPreview.bootTimeoutSeconds` | `900` | 等待 Android 开机的最长时间，单位：秒 |
| `apkPreview.frameIntervalMs` | `500` | 每次截图后的等待时间，单位：毫秒 |

例如，Windows 用户可在用户 `settings.json` 中指定 E 盘：

```json
{
  "apkPreview.runtimeDirectory": "E:\\apk_server\\runtime"
}
```

## 运行方式与文件存放

插件在本机启动独立的 **Android 模拟器**，将 APK 安装到虚拟设备，通过 **ADB** 发送操作，并把连续截图显示在 VS Code 中。适合检查界面、布局和版本差异；截图刷新方式不适合评估游戏或视频的流畅度。Remote / SSH / WSL 模式下，运行环境位于扩展宿主所在机器。

| 内容 | 存放位置与规则 |
| --- | --- |
| APK 缓存 | 工作区的 `.apk_server/cache/`，最多 **5 个完整 APK**；加载第 6 个前清理最久未访问的缓存 |
| Android 环境 | 默认使用插件全局持久目录的 `runtime/`，或配置的 `runtimeDirectory`，跨项目共用；完整缓存命中时无需联网 |

将 `.apk_server/` 加入项目的 `.gitignore`，避免提交安装包缓存。

升级时会优先复用旧工作区中已下载的 SDK。相同 APK 可复用已运行的应用；切换版本若因签名或降级限制需要重装，会清空该应用在虚拟设备中的数据。APK 在本机运行，不会上传到云端。

支持目标平台为 **Linux x64、Windows 10 / 11 x64、macOS Intel / Apple Silicon**；macOS 尚未实机验收。Linux 和 Windows 的硬件加速模式已验证；纯软件模式启动可能需要数分钟，Windows 无硬件加速时仍属实验支持。运行环境已下载后，打开预览仍需要 Android 开机时间。
