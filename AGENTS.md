# 项目约定

- 此项目是 VS Code APK Preview 插件，仓库为 `https://github.com/serendipitylin0731/apk_server.git`。
- 用户要求安装后无需预装 Android Studio、SDK、Java、真机或云服务。维持首次使用自动下载运行环境的流程，不改成要求用户手动部署后端。
- APK 缓存放在工作区根目录 `.apk_server/cache/`，严格最多 5 个完整 APK，按最近访问时间淘汰。Android 运行环境另放 `.apk_server/runtime/`。
- 每次交付更新均更新版本及 `CHANGELOG.md`，并将安装包放在仓库根目录 `release/`。修复和细节调整递增 patch，兼容的新功能递增 minor，破坏兼容或重大架构变化递增 major。
- 使用 `npm run release:version -- patch|minor|major` 同步版本与锁文件。首版为 `0.1.0`。
- 发布前运行 `npm run check`、`npm test` 和 `npm run package`，验证 VSIX 包含入口、Webview 资源及生产依赖。
- 用户已要求使用 GitHub 管理版本并发布 GitHub Release。在连接和权限允许时提交并推送源码、安装包及相应 `v<版本>` 标签；标签触发 `.github/workflows/release.yml`。受阻时明确报告，不声称已经发布。
- 不把 `.apk_server`、下载链接中的凭据、Android 镜像或用户 APK 提交到仓库。
