import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
export function webviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = randomBytes(24).toString('base64');
  const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', name));
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link href="${asset('preview.css')}" rel="stylesheet"><title>APK 安装预览</title></head>
<body><header><div class="brand"><img class="logo" src="${asset('icon.png')}" alt="" width="40" height="40"><div><strong>APK Preview</strong><small>在编辑器中运行 Android 应用</small></div></div><button id="logs" class="quiet">运行日志 ↗</button></header>
<main><aside><div class="section-title">安装包 <span>APK</span></div><div class="file-card"><span class="file-icon">↧</span><strong id="filename">选择安装包</strong><p id="source">点击 APK 文件，或选择其他来源</p></div>
<div class="source-actions"><button id="choose">选择本地 APK</button><button id="url">从 URL 下载</button></div>
<button id="load" class="primary">加载预览</button><button id="reload" class="quiet" hidden>重新下载并加载</button>
<div id="progress-area" hidden role="status" aria-live="polite"><div class="progress-header"><span id="stage"></span><button id="cancel" class="quiet">取消</button></div><progress id="progress" max="100"></progress><span id="transferred"></span></div>
<div id="notice" class="notice">插件会在激活时检查 Android 环境。需要重新准备时，在命令面板运行「APK Preview: 准备 Android 运行环境」。</div>
<div class="section-title recent-title">最近使用 <span id="cache-count">0 / 5</span></div><div id="history" class="history"></div>
<footer>缓存保存在工作区 <code>.apk_server</code><br>第 6 个安装包会替换最久未使用的缓存。</footer></aside>
<section class="preview"><div class="toolbar"><div class="segmented" role="group" aria-label="设备模式"><button id="phone" aria-pressed="true">▯ 手机竖屏</button><button id="tablet" aria-pressed="false">▭ 平板横屏</button></div><span id="status"><i></i>等待加载</span><button id="expand-preview" aria-expanded="false" aria-controls="viewport" hidden>放大预览</button></div>
<div id="error" class="error" role="alert" hidden></div>
<div id="viewport"><div id="empty"><div class="empty-device"><span>▶</span></div><h2>预览实际安装效果</h2><p>加载 APK 后，应用会在独立 Android 环境中运行。</p></div><div id="device" class="phone" hidden><div class="camera"></div><canvas id="screen" role="img" aria-label="Android 实时运行画面"></canvas><textarea id="device-input" rows="1" aria-label="向 Android 输入文字" aria-describedby="interaction-help" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea><div class="device-label" id="app-info"></div></div></div>
<div id="controls" hidden><div class="navigation"><button data-key="back" aria-label="返回">◁ 返回</button><button data-key="home" aria-label="主屏幕">○ 主屏</button><button data-key="recent" aria-label="最近应用">□ 最近</button></div><small id="interaction-help">点击应用输入框后可直接打字或粘贴，按 Tab 离开画面。支持滚轮滚动、拖动和长按。</small></div>
</section></main><script nonce="${nonce}" src="${asset('preview.js')}"></script></body></html>`;
}
