import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';

export function webviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, nonce = randomBytes(24).toString('base64')): string {
  const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', name));
  const source = webview.cspSource;
  // srcdoc inherits this policy. Only packaged styles and scripts receive its nonce.
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src about:; img-src ${source} data:; font-src data:; style-src ${source} 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none';">
<link href="${asset('preview.css')}" rel="stylesheet"><title>APK Preview</title></head>
<body data-engine="local"><header><div class="brand"><img class="logo" src="${asset('icon.png')}" alt="" width="40" height="40"><div><strong>APK Preview</strong><small>本地资源预览</small></div></div><button id="logs" class="quiet">运行日志 ↗</button></header>
<main><aside><div class="section-title">安装包 <span>APK</span></div><div class="file-card"><span class="file-icon">↧</span><strong id="filename">选择安装包</strong><p id="source">点击 APK 文件，或选择其他来源</p></div>
<div class="source-actions"><button id="choose">选择本地 APK</button><button id="url">从 URL 下载</button></div>
<button id="load" class="primary">加载预览</button><button id="reload" class="quiet" hidden>重新下载并加载</button>
<div id="progress-area" hidden role="status" aria-live="polite"><div class="progress-header"><span id="stage"></span><button id="cancel" class="quiet">取消</button></div><progress id="progress" max="100"></progress><span id="transferred"></span></div>
<dl id="package-details" hidden></dl>
<div class="section-title recent-title">最近使用 <span id="cache-count">0 / 5</span></div><div id="history" class="history"></div>
<footer>缓存保存在工作区 <code>.apk_server</code><br>第 6 个安装包会替换最久未使用的缓存。</footer></aside>
<section class="preview"><div class="toolbar"><div class="segmented" role="group" aria-label="设备模式"><button id="phone" aria-pressed="true">▯ 手机竖屏</button><button id="tablet" aria-pressed="false">▭ 平板横屏</button></div><span id="status" role="status">等待加载</span><button id="expand-preview" aria-expanded="false" aria-controls="viewport" hidden>放大预览</button></div>
<div id="error" class="error" role="alert" hidden></div><div id="local-tools" hidden>
<label id="local-page-field">页面 <select id="local-page"></select></label>
<label id="local-script-field" hidden><input type="checkbox" id="local-scripts" autocomplete="off">运行包内网页脚本</label></div>
<div id="viewport"><div id="empty"><div class="empty-device" aria-hidden="true"><span>▶</span></div><h2>预览 APK 资源</h2><p>加载安装包后，可以查看包内网页和 Android 布局。</p></div>
<div id="device" class="phone" hidden><div id="local-content"></div><div class="device-label" id="app-info"></div></div></div>
<p id="local-detail" hidden></p>
</section></main><script nonce="${nonce}" src="${asset('preview.js')}"></script></body></html>`;
}
