安装包保存在此目录：`apk-preview-<版本>.vsix`，旁边提供 `.sha256` 校验文件。

请选择最新版本。`0.1.6` 增强 Windows 和未开启硬件虚拟化时的自动兼容处理；建议使用此版本或更新版本。

在 VS Code 扩展面板菜单中选择“从 VSIX 安装…”，选中安装包即可。运行环境会在第一次加载 APK 时自动下载。

运行 `npm run package` 生成当前版本；推送 `v<版本>` 标签后，GitHub Actions 会验证、重新打包并发布到 GitHub Release。
