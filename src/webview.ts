import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
export function webviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = randomBytes(24).toString('base64');
  const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', name));
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link href="${asset('preview.css')}" rel="stylesheet"><title>APK 安装预览</title></head>
<body><header><div class="brand"><span class="logo">A</span><div><strong>APK Preview</strong><small>在编辑器中运行 Android 应用</small></div></div><button id="logs" class="quiet">运行日志 ↗</button></header>
<main><aside><div class="section-title">安装包 <span>APK</span></div><div class="file-card"><span class="file-icon">↧</span><strong id="filename">选择安装包</strong><p id="source">点击 APK 文件，或选择其他来源</p></div>
<div class="source-actions"><button id="choose">选择本地 APK</button><button id="url">从 URL 下载</button></div>
<button id="load" class="primary">加载预览</button><button id="reload" class="quiet" hidden>重新下载并加载</button>
<div id="progress-area" hidden role="status" aria-live="polite"><div class="progress-header"><span id="stage"></span><button id="cancel" class="quiet">取消</button></div><progress id="progress" max="100"></progress><span id="transferred"></span></div>
<div id="error" class="error" role="alert" hidden></div><div id="notice" class="notice">插件会在激活时检查 Android 环境。需要重新准备时，在命令面板运行「APK Preview: 准备 Android 运行环境」。</div>
<div class="section-title recent-title">最近使用 <span id="cache-count">0 / 5</span></div><div id="history" class="history"></div>
<footer>缓存保存在工作区 <code>.apk_server</code><br>第 6 个安装包会替换最久未使用的缓存。</footer></aside>
<section class="preview"><div class="toolbar"><div class="segmented" role="group" aria-label="设备模式"><button id="phone" aria-pressed="true">▯ 手机竖屏</button><button id="tablet" aria-pressed="false">▭ 平板横屏</button></div><span id="status"><i></i>等待加载</span></div>
<div id="viewport"><div id="empty"><div class="empty-device"><span>▶</span></div><h2>预览实际安装效果</h2><p>加载 APK 后，应用会在独立 Android 环境中运行。<br>在画面上点击、拖动，即可操作应用。</p></div><div id="device" class="phone" hidden><div class="camera"></div><img id="screen" draggable="false" alt="Android 实时运行画面" tabindex="0"><div class="device-label" id="app-info"></div></div></div>
<div id="controls" hidden><div class="navigation"><button data-key="back" aria-label="返回">◁ 返回</button><button data-key="home" aria-label="主屏幕">○ 主屏</button><button data-key="recent" aria-label="最近应用">□ 最近</button></div><form id="text-form"><input id="text" placeholder="输入英文或数字发送到 Android" maxlength="200" aria-label="输入文字"><button type="submit">发送</button></form><small>画面采用连续截图刷新，点击 / 拖动可交互。应用固定方向时，以应用自身行为为准。</small></div>
</section></main><script nonce="${nonce}" src="${asset('preview.js')}"></script></body></html>`;
}
