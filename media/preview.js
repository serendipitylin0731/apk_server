(() => {
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const send = (command, data = {}) => vscode.postMessage({ command, ...data });
  const expand = $('expand-preview');
  const setExpanded = value => {
    document.body.classList.toggle('expanded-preview', value);
    expand.setAttribute('aria-expanded', String(value));
    expand.textContent = value ? '还原布局' : '放大预览';
  };
  expand.addEventListener('click', () => setExpanded(expand.getAttribute('aria-expanded') !== 'true'));
  let busy = false, ready = false;
  const size = n => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + ' GiB' : (n / 1024 ** 2).toFixed(1) + ' MiB';
  const updateControls = () => {
    for (const id of ['load', 'reload', 'choose', 'url', 'phone', 'tablet']) $(id).disabled = busy;
    document.querySelectorAll('#history button').forEach(button => { button.disabled = busy; });
  };
  for (const [id, command] of Object.entries({ load: 'load', reload: 'reload', choose: 'choose', url: 'url', cancel: 'cancel', logs: 'logs' })) $(id).addEventListener('click', () => send(command));
  for (const mode of ['phone', 'tablet']) $(mode).addEventListener('click', () => send('mode', { mode }));
  const content = $('local-content'), select = $('local-page');
  const details = $('package-details');
  const heading = $('empty').querySelector('h2'), description = $('empty').querySelector('p');
  const initialHeading = heading.textContent, initialDescription = description.textContent;
  select.addEventListener('change', () => send('localPage', { id: select.value }));
  let appFrame;
  function clearDocument() {
    appFrame?.port.close();
    appFrame = undefined;
    content.replaceChildren();
  }
  function updateDetail() {
    $('local-detail').textContent = [appFrame?.notice, $('local-detail').dataset.description].filter(Boolean).join(' ');
  }
  function updateResource(data) {
    const item = data.local;
    const loaded = ready && !!item;
    const hasPage = loaded && item.kind !== 'info';
    const info = loaded && item.kind === 'info';
    if (!hasPage) clearDocument();
    $('device').hidden = !hasPage;
    $('empty').hidden = hasPage;
    heading.textContent = info ? (item.title || '安装包信息') : initialHeading;
    description.textContent = info ? item.detail : initialDescription;
    $('local-detail').hidden = !hasPage || !item.detail;
    $('local-detail').dataset.description = hasPage ? item.detail : '';
    updateDetail();
    $('app-info').textContent = hasPage ? item.title : '';
    details.hidden = !loaded;
    details.replaceChildren();
    if (loaded) {
      for (const [label, value] of [['包名', item.packageName], ['版本', item.version], ['入口', item.activity]]) {
        if (!value) continue;
        const term = document.createElement('dt'), description = document.createElement('dd');
        term.textContent = label; description.textContent = value;
        details.append(term, description);
      }
    }
    const pages = loaded ? item.pages : [];
    if (pages.length !== select.options.length || pages.some((p, i) => select.options[i].value !== p.id || select.options[i].text !== p.label)) {
      select.replaceChildren(...pages.map(p => new Option(p.label, p.id)));
    }
    if (loaded) select.value = item.selected;
    $('local-tools').hidden = pages.length <= 1;
    select.disabled = busy || !loaded;
  }
  function showDocument(data) {
    if (typeof data.page !== 'string' || typeof data.scripts !== 'boolean') return;
    clearDocument();
    if (!data.page) return;
    const frame = document.createElement('iframe');
    frame.title = '安装包内的页面';
    frame.referrerPolicy = 'no-referrer';
    // Let packaged submit handlers run. Both CSPs block form navigation.
    frame.setAttribute('sandbox', data.canvas ? 'allow-scripts' : data.scripts ? 'allow-scripts allow-forms' : '');
    if (Number.isSafeInteger(data.serviceId)) {
      const { port1, port2 } = new MessageChannel();
      const session = appFrame = { id: data.serviceId, port: port1, canvas: data.canvas, pending: new Set(), notice: data.canvas ? '' : '正在加载车站目录…' };
      port1.onmessage = event => {
        if (session !== appFrame || !event.data || typeof event.data !== 'object') return;
        if (data.canvas) {
          const { id, action, value } = event.data;
          if (!Number.isSafeInteger(id) || id <= 0 || session.pending.has(id) || session.pending.size >= 8 ||
              !['read', 'restore', 'save', 'images'].includes(action)) return;
          session.pending.add(id);
          send('serviceRequest', { serviceId: session.id, id, action, value });
          return;
        }
        if (event.data.type === 'background') {
          const { phase, count } = event.data;
          if (['start', 'complete', 'failed', 'cancel'].includes(phase) && Number.isSafeInteger(count)) {
            send('backgroundSearch', { serviceId: session.id, phase, count });
          }
          return;
        }
        const { id, method, path, body, localUI } = event.data;
        if (!Number.isSafeInteger(id) || id <= 0 || session.pending.has(id) || session.pending.size >= 8 ||
            !['GET', 'POST'].includes(method) || typeof path !== 'string' || path.length > 600 ||
            typeof body !== 'string' || body.length > 65536 || typeof localUI !== 'boolean') return;
        session.pending.add(id);
        send('serviceRequest', { serviceId: session.id, id, method, path, body, localUI });
      };
      frame.addEventListener('load', () => {
        // Only this opaque document gets the port. Never forward VS Code messages.
        if (session !== appFrame) return;
        frame.contentWindow.postMessage({ type: data.canvas ? 'apkPreview.canvas' : 'apkPreview.service' }, '*', [port2]);
        if (data.canvas && data.visible === false) port1.postMessage({ visible: false });
      }, { once: true });
    }
    updateDetail();
    frame.srcdoc = data.page;
    content.appendChild(frame);
  }
  window.addEventListener('message', event => {
    // VS Code's webview shell forwards messages from the webview's own origin.
    // A sandboxed APK document has an opaque origin, even with scripts enabled.
    const synthetic = event.source === null && event.origin === '';
    if (!synthetic && (event.origin === 'null' || event.origin !== window.origin)) return;
    if (event.source && event.source === document.querySelector('#local-content iframe')?.contentWindow) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'state') {
      expand.hidden = !data.ready || data.local?.kind === 'info';
      if (expand.hidden) setExpanded(false);
      busy = data.busy; ready = data.ready;
      $('filename').textContent = data.source?.name ?? '选择安装包';
      $('source').textContent = data.source?.display ?? '请选择 APK 文件';
      $('error').hidden = !data.error; $('error').textContent = data.error ?? '';
      $('load').textContent = ready ? '重新加载预览' : '加载预览';
      $('reload').hidden = !data.source; $('progress-area').hidden = !busy;
      const running = { web: '包内网页', layout: '布局预览', canvas: '交互画布', info: '安装包信息' }[data.local?.kind] ?? '资源已读取';
      $('status').textContent = ready ? running : busy ? '正在准备' : '等待加载';
      $('status').classList.toggle('ready', ready);
      for (const mode of ['phone', 'tablet']) $(mode).setAttribute('aria-pressed', String(data.mode === mode));
      $('device').className = data.mode;
      updateResource(data);
      $('history').replaceChildren(); $('cache-count').textContent = `${data.history.length} / 5`;
      if (!data.history.length) { const p = document.createElement('p'); p.className = 'none'; p.textContent = '加载后的安装包会保留在这里，点击即可切换。'; $('history').append(p); }
      for (const item of data.history) {
        const button = document.createElement('button'), title = document.createElement('strong'), detail = document.createElement('small');
        title.textContent = item.name; detail.textContent = `${size(item.bytes)} · ${new Date(item.lastAccess).toLocaleString()}`;
        button.classList.toggle('active', item.current); button.append(title, detail); button.addEventListener('click', () => send('recent', { id: item.id })); $('history').append(button);
      }
      updateControls();
    } else if (data.type === 'progress') {
      $('stage').textContent = data.message;
      if (data.transfer?.total) { $('progress').value = Math.min(100, data.transfer.received / data.transfer.total * 100); $('transferred').textContent = `${size(data.transfer.received)} / ${size(data.transfer.total)}`; }
      else { $('progress').removeAttribute('value'); $('transferred').textContent = data.transfer ? `${size(data.transfer.received)} · 总大小未知` : ''; }
    } else if (data.type === 'localDocument') {
      showDocument(data);
    } else if (data.type === 'canvasVisibility' && appFrame?.canvas && appFrame.id === data.serviceId) {
      appFrame.port.postMessage({ visible: data.visible });
    } else if (data.type === 'serviceReply' && appFrame && appFrame.id === data.serviceId && appFrame.pending.delete(data.id)) {
      appFrame.notice = data.notice;
      updateDetail();
      appFrame.port.postMessage({ id: data.id, status: data.status, body: data.body });
    }
  });
  send('ready');
})();
