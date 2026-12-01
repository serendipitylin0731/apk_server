# 项目约定

- 用户明确禁止在 C 盘进行任何测试，或存放 Android 镜像、SDK、测试缓存及临时文件。Windows 测试只能创建并使用 `E:\apk_server`，包括下载、运行环境、日志、缓存及 TEMP / TMP / AppData / 用户配置等临时目录；启动进程前必须设置并核对这些路径。不得重新创建已清理的 C 盘 `apk-preview-native-test`。Linux 开发测试可使用本项目 Linux 工作区。
- 按用户要求先完成 Linux 版本的优化、验收、打包和发布，再继续 Windows 专属适配与实机性能测试。
- WSL 的 `/wsl-capture-crash` 会将 Linux 原生进程转储写到宿主 C 盘，`ulimit -c 0` 对管道转储无效。所有原生测试必须使用进程级禁转储保护；不得仅凭 Linux 工作目录判断宿主磁盘安全。在 WSL 活动交换文件仍位于 C 盘时，不启动运行在 WSL 内的大内存 Android 模拟器测试。
- WSL 与其他任务共用时，模拟器压测在独立的 Linux runner 上执行，保留 WSL 的交换配置和其他进程。
- 此项目是 VS Code APK Preview 插件，仓库为 `https://github.com/serendipitylin0731/apk_server.git`。
- 用户要求安装后无需预装 Android Studio、SDK、Java、真机或云服务。维持首次使用自动下载运行环境的流程，不改成要求用户手动部署后端。
- APK 缓存放在工作区根目录 `.apk_server/cache/`，严格最多 5 个完整 APK，按最近访问时间淘汰。Android 运行环境使用插件全局持久目录的 `runtime/`，或用户配置的 `apkPreview.runtimeDirectory`，跨工作区、重启和插件升级复用。优先从旧工作区 `.apk_server/runtime/` 复制已下载的 SDK，完整缓存命中时不得访问网络；设备初始化错误不得触发重新下载。
- 每次交付更新均更新版本及 `CHANGELOG.md`。安装包和校验文件只发布到 GitHub Release；仓库根目录 `release/` 仅作为被 Git 忽略的本地打包目录，不提交其中任何文件。修复和细节调整递增 patch，兼容的新功能递增 minor，破坏兼容或重大架构变化递增 major。
- 使用 `npm run release:version -- patch|minor|major` 同步版本与锁文件。首版为 `0.1.0`。
- 发布前运行 `npm run check`、`npm test` 和 `npm run package`，验证 VSIX 包含入口、Webview 资源及生产依赖。
- 用户已要求使用 GitHub 管理源码版本并发布 GitHub Release。在连接和权限允许时提交并推送源码及相应 `v<版本>` 标签；标签触发 `.github/workflows/release.yml`，从标签源码构建安装包并上传 VSIX 与 SHA-256 附件，不依赖仓库中的安装包。受阻时明确报告，不声称已经发布。
- 不把 `.apk_server`、下载链接中的凭据、Android 镜像或用户 APK 提交到仓库。
