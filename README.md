# APK Preview

<img src="media/icon.png" alt="APK Preview 插件图标" width="80" height="80">

在 VS Code 里打开 APK，直接操作包内网页、检查 Android 布局，或切换手机竖屏和平板横屏比较不同版本。无需安装 Android SDK、Java 或模拟器。

## 安装与使用

1. 从 [GitHub Releases](https://github.com/serendipitylin0731/apk_server/releases) 下载 `.vsix`。在 VS Code 1.140 或更高版本的扩展面板菜单中选择 **从 VSIX 安装…**。
2. 打开工作区，选择一个 `.apk` 并点击 **加载预览**。包内脚本和支持的应用服务会自动运行并可联网，请只加载来源可信的 APK。
3. 在预览中直接输入、滚动和点击。用顶部按钮切换方向或放大，用左侧的本地文件、URL 和最近使用列表切换安装包。

## 用「轨迹」测试行程规划

在 **Windows x64 或 Linux x64** 中加载兼容的「轨迹」APK，选择出发站、到达站和日期，点击 **自动规划**。可以查看搜索进度、停止并保留现有方案，或打开车次字头说明。开启后台搜索后，切到其他编辑器，完成时会收到 VS Code 提醒。

插件内置 Python 3.13，读取 APK 自带的 Chaquopy 入口、规划代码和依赖。车型、时段、途经站和换乘条件会原样交给包内服务。查询通过宿主机网络发往 12306，旧版还会检查公开 GTFS 时刻表更新。无需另外下载运行环境或部署后端。

Windows 本地窗口可直接使用，无需 WSL。请把工作区放在本地 NTFS 磁盘，服务使用受限令牌和作业对象。Linux 或 WSL 窗口的扩展宿主需要支持 Landlock ABI 3 和 seccomp。无法启用隔离时，插件会停止启动服务并显示原因。

## 其他 APK 的支持范围

- **网页**支持包内 HTML、CSS、图片、经典脚本和自包含的 JavaScript 模块，包括 Chaquopy 的 `app.imy` 内嵌网页。网页联网遵循浏览器跨域规则。
- **XML 布局**可近似呈现常见控件、方向、文字和颜色。多个页面或布局可从资源列表选择。
- **Android 原生功能**需要 Android 环境。插件不执行 DEX、原生库或任意 Python 应用，也无法验证系统安装、原生通知权限、Compose 或 Flutter 的运行效果。

## 缓存与设置

默认无需配置。工作区 `.apk_server/cache/` 最多保存 5 个完整 APK，按最近访问时间淘汰。站名表保存在 `.apk_server/rail-stations.json`。点击 **重新下载并加载** 可刷新安装包和站名表。

切换方向保留页面状态。切换 APK、切换资源或关闭预览会停止行程服务并清理临时文件。临时目录位于 Windows 工作区的 `.apk_server/` 或 Linux 本地临时目录。服务进程的内存上限为 224 MiB，宿主机可用内存不足 512 MiB 时暂停启动。遇到问题可执行 **APK Preview: 查看运行日志**。
