# 插件图标

文件：[`media/icon.png`](../media/icon.png)。`package.json` 的 `icon` 字段引用此文件，供 VS Code 扩展列表和详情页显示。

图形将 APK 文档的折角和手机轮廓结合，以绿色播放按钮表示加载预览。深蓝底、白色粗线和无文字设计适合缩小显示。

使用内置 imagegen 工具生成，保留生成的 PNG 图片。最终生成提示词：

```text
Use case: logo-brand. Asset type: the actual PNG extension icon for APK Preview, a VS Code extension that installs and interactively previews Android APK files. Create one finished square icon, 1024 by 1024 pixels, ready to ship, not a presentation or mockup. Design a single distinctive, very simple symbol combining an APK document/package with a phone screen: a bold rounded upright document silhouette whose upper right corner folds inward, also reading as a smartphone, with a centered right-pointing play triangle and a short bottom home indicator. Use the Android-green and VS Code-blue associations with a deep navy background filling the entire square edge to edge, a crisp near-white screen/document outline, and a vivid mint-green play symbol. Flat graphic design, precise geometric shapes, clean curves, thick consistent strokes, a balanced centered silhouette with generous safe padding. Prioritize immediate recognition at 48 px and 128 px. No text or letters, no existing brand marks or mascot, no multiple variants, no grid, no device photo, no 3D, no shadows, no texture, no watermark. The final image itself must be only the square extension icon.
```
