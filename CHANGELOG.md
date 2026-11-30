# 更新记录

遵循语义化版本：修复使用 patch，兼容的新功能使用 minor，破坏兼容的变更使用 major。

## [Unreleased]

## [0.1.0] - 2026-11-30

- 首版：选中 APK 打开专用预览页，点击加载后自动缓存、安装和启动。
- 首次使用自动下载并校验 Google 官方 Android 运行环境，无需预装 SDK、Java 或 Android Studio。
- 支持手机竖屏 / 平板横屏、触控、滑动、导航键和英文文字输入。
- 支持本地文件、HTTP / HTTPS 下载、进度显示、取消和手动重新下载。
- 最多保留 5 个 APK，按最近访问顺序淘汰，切换版本复用 Android 进程。
- 添加版本化 VSIX 打包、SHA-256 校验文件、CI 和 GitHub Release 工作流。
