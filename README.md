# APK Preview

<img src="media/icon.png" alt="APK Preview 插件图标" width="80" height="80">

在 VS Code 中打开一个 APK，可以直接查看包内网页和 Android 布局，比较手机竖屏、平板横屏和不同版本的界面。预览完全在本机生成，无需 Android SDK、Java 或虚拟机。

## 安装与使用

1. 从 [GitHub Releases](https://github.com/serendipitylin0731/apk_server/releases) 下载 `.vsix`。在 VS Code 1.140 或更高版本的扩展面板菜单中选择 **从 VSIX 安装…**。
2. 打开项目文件夹，选择 `.apk`，点击 **加载预览**。也可以选择本地文件、输入下载 URL，或从最近使用列表切换版本。
3. 有多个包内页面或布局时，从资源列表选择。点击 **手机竖屏**、**平板横屏** 或 **放大预览** 调整显示。网页内可直接打字和滚动。

首次加载会显示缓存进度。工作区的 `.apk_server/cache/` 最多保存 5 个完整 APK，按最近访问时间淘汰。URL 指向的包有更新时，点击 **重新下载并加载**。

## 能预览什么

| APK 内容 | 本地预览效果 |
| --- | --- |
| HTML 网页 | 读取包内 HTML、CSS 和图片，支持 Chaquopy 的 `assets/chaquopy/app.imy`。包内经典脚本和自包含的 JavaScript 模块会在隔离页面中自动运行。 |
| Android XML 布局 | 近似呈现常见控件、布局方向、文本、颜色和尺寸。多个布局可从资源列表选择。 |
| 动态生成的原生界面 | 显示可解析的包名、版本、启动入口。Compose、Flutter、DEX 与原生库中的业务代码需要各自的运行环境。 |

## 联网与选站

加载预览后，包内脚本可通过宿主机网络使用 `fetch`、XMLHttpRequest 和 WebSocket。网页请求遵循浏览器的跨域和混合内容规则。仅运行打包在 APK 内的脚本，Android 原生接口和应用自带的 Python 服务不可用。

预览「轨迹」时，点击出发或到达车站，输入站名或拼音，勾选后点击 **完成**。扩展从 12306 获取公开站名表，保存在工作区 `.apk_server/rail-stations.json`。再次打开会复用本地目录，点击 **重新下载并加载** 可更新。实际查票和规划行程仍需应用后端。

## 速度与设置

本版按需激活，直接在 VS Code 的 Webview 中显示资源，无需配置运行环境。编辑器只保留最近一次解析结果，关闭后保留最多 30 秒。重复加载同一 APK 可复用首页文档，切换横竖屏时保留输入、选择和滚动位置。

旧版本的 `apkPreview.runtimeDirectory`、加速、快照和 SDK 设置在本版中不再使用。升级不会清理磁盘上已有的 SDK 或镜像。打开失败时可执行 **APK Preview: 查看运行日志**。
