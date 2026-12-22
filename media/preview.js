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
  const filter = $('local-filter');
  let pages = [], selected = '', packageId = '';
  function listPages() {
    const terms = filter.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const items = terms.length ? pages.filter(p => terms.every(term => p.label.toLowerCase().includes(term))) : pages;
    const options = items.map(p => new Option(p.label, p.id));
    const index = items.findIndex(p => p.id === selected);
    if (index < 0) {
      const prompt = new Option(!items.length ? '未找到页面' : terms.length
        ? '找到 ' + items.length + ' 个页面，回车打开第一个' : '选择要分析的页面', '');
      prompt.disabled = true; options.unshift(prompt);
    }
    select.replaceChildren(...options);
    select.selectedIndex = Math.max(0, index);
    select.disabled = busy || !items.length;
  }
  select.addEventListener('change', () => { if (select.value) send('localPage', { id: select.value }); });
  filter.addEventListener('input', listPages);
  filter.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || busy) return;
    const first = Array.from(select.options).find(opt => !opt.disabled);
    if (first) send('localPage', { id: first.value });
  });
  let appFrame, links;
  const fallback = $('static-preview');
  fallback.addEventListener('click', () => {
    if (!busy && appFrame?.alternative) send('localPage', { id: appFrame.alternative });
  });
  function clearDocument() {
    fallback.hidden = true;
    links?.close();
    links = undefined;
    appFrame?.port.close();
    appFrame = undefined;
    $('session-diagnostics')?.remove();
    content.replaceChildren();
  }
  function updateDetail() {
    $('local-detail').textContent = [appFrame?.issue, appFrame?.notice, $('local-detail').dataset.description].filter(Boolean).join(' ');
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
    const report = loaded && item.inspection;
    $('compatibility').hidden = !report;
    const body = $('compatibility-body');
    body.replaceChildren();
    if (report) {
      for (const [label, items, join] of [
        ['识别到的界面与框架', report.engines], ['安装包组成', report.components],
        ['预览限制', report.limits, ' '], ['声明的权限（未授予）', report.permissions]
      ]) {
        if (!items?.length) continue;
        const key = document.createElement('strong'), value = document.createElement('p');
        key.textContent = label; value.textContent = items.join(join ?? '、');
        body.append(key, value);
      }
    }
    if (appFrame?.issues) showIssues(appFrame);
    const source = data.source?.display ?? '';
    if (!loaded || source !== packageId) filter.value = '';
    packageId = source;
    const choices = loaded ? item.pages : [];
    const needsOptions = pages.length !== choices.length || selected !== item?.selected ||
      choices.some((p, i) => pages[i].id !== p.id || pages[i].label !== p.label);
    pages = choices; selected = item?.selected ?? '';
    if (needsOptions) listPages();
    $('local-tools').hidden = pages.length <= 1;
    filter.hidden = pages.length < 12;
    filter.disabled = busy || !loaded;
    select.disabled = busy || !loaded || !Array.from(select.options).some(opt => !opt.disabled);
  }
  function showIssues(session) {
    if (!session.issues?.size) return;
    const group = $('session-diagnostics') ?? document.createElement('div');
    group.id = 'session-diagnostics';
    const key = document.createElement('strong');
    key.textContent = '当前页面提示';
    group.replaceChildren(key, ...[...session.issues].map(message => {
      const row = document.createElement('p'); row.textContent = message; return row;
    }));
    $('compatibility-body').prepend(group);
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
    if (!data.canvas && data.scripts && data.page.includes('data-apk-target=')) {
      const { port1, port2 } = new MessageChannel();
      links = port1;
      port1.onmessage = event => {
        if (links !== port1 || busy || typeof event.data !== 'string' || event.data.length > 1024) return;
        const target = (pages.find(p => p.id === selected)?.webRoot ?? 'web:') + event.data;
        if (pages.some(p => p.id === target)) send('localPage', { id: target });
      };
      frame.addEventListener('load', () => {
        if (links === port1) frame.contentWindow.postMessage({ type: 'apkPreview.links' }, '*', [port2]);
      }, { once: true });
    }
    if (Number.isSafeInteger(data.serviceId)) {
      const { port1, port2 } = new MessageChannel();
      const session = appFrame = { id: data.serviceId, selected, port: port1, canvas: data.canvas, pending: new Set(), notice: data.rail ? '正在加载车站目录…' : '' };
      port1.onmessage = event => {
        if (session !== appFrame || !event.data || typeof event.data !== 'object') return;
        if (data.canvas) {
          if (event.data.type === 'diagnostic' && typeof event.data.message === 'string') {
            if (event.data.stopped === true) {
              const { operation, exception, ready } = event.data;
              send('canvasFailure', { serviceId: session.id, operation, exception, ready });
              const layout = pages.find(p => p.id.startsWith('layout:') || p.id.startsWith('portable:'));
              const alternative = layout ?? pages.find(p => p.id === 'images');
              if (alternative) {
                session.alternative = alternative.id;
                fallback.hidden = false;
                fallback.textContent = layout ? '查看静态布局' : '查看包内图片';
              }
            }
            session.issue = event.data.message.slice(0, 200);
            session.issues ??= new Set();
            if (session.issues.size < 16) session.issues.add(session.issue);
            showIssues(session);
            $('status').textContent = '界面受限';
            $('status').classList.remove('ready');
            updateDetail(); return;
          }
          const { id, action, value } = event.data;
          if (!Number.isSafeInteger(id) || id <= 0 || session.pending.has(id) || session.pending.size >= 8 ||
              !['read', 'restore', 'save', 'images', 'entry', 'memory'].includes(action)) return;
          session.pending.add(id);
          send('serviceRequest', { serviceId: session.id, id, action, value });
          return;
        }
        if (data.rail && event.data.type === 'background') {
          const { phase, count } = event.data;
          if (['start', 'complete', 'failed', 'cancel'].includes(phase) && Number.isSafeInteger(count)) {
            send('backgroundSearch', { serviceId: session.id, phase, count });
          }
          return;
        }
        const { id, method, path, body, localUI } = event.data;
        if (!Number.isSafeInteger(id) || id <= 0 || session.pending.has(id) || session.pending.size >= 8 ||
            !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method) || typeof path !== 'string' || path.length > 600 ||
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
      const running = { web: '包内网页', layout: '布局预览', canvas: '交互画布', activity: '交互界面', images: '静态图片', info: '安装包信息' }[data.local?.kind] ?? '资源已读取';
      $('status').textContent = ready ? running : busy ? '正在准备' : '等待加载';
      $('status').classList.toggle('ready', ready);
      for (const mode of ['phone', 'tablet']) $(mode).setAttribute('aria-pressed', String(data.mode === mode));
      $('device').className = data.mode;
      updateResource(data);
      if (appFrame?.issue && selected === appFrame.selected) {
        $('status').textContent = '界面受限';
        $('status').classList.remove('ready');
      }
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
    } else if (data.type === 'canvasMemory' && appFrame?.canvas && appFrame.id === data.serviceId) {
      appFrame.port.postMessage({ memory: data.bytes });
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
