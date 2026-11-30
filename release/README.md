安装包保存在此目录：`apk-preview-<版本>.vsix`，旁边提供 `.sha256` 校验文件。

在 VS Code 扩展面板菜单中选择“从 VSIX 安装…”，选中安装包即可。运行环境会在第一次加载 APK 时自动下载。

运行 `npm run package` 生成当前版本；推送 `v<版本>` 标签后，GitHub Actions 会验证、重新打包并发布到 GitHub Release。
