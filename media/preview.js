(() => {
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const send = (command, data = {}) => vscode.postMessage({ command, ...data });
  let busy = false, ready = false, pointer, move, moveFrame;
  let nextFrame = 0, paintedFrame = 0;
  const size = n => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + ' GiB' : (n / 1024 ** 2).toFixed(1) + ' MiB';
  const updateControls = () => {
    for (const id of ['load', 'reload', 'choose', 'url', 'phone', 'tablet']) $(id).disabled = busy;
    document.querySelectorAll('#history button').forEach(button => { button.disabled = busy; });
    document.querySelectorAll('#controls button, #controls input').forEach(element => { element.disabled = busy || !ready; });
  };
  for (const [id, command] of Object.entries({ load: 'load', reload: 'reload', choose: 'choose', url: 'url', cancel: 'cancel', logs: 'logs' })) $(id).addEventListener('click', () => send(command));
  for (const mode of ['phone', 'tablet']) $(mode).addEventListener('click', () => send('mode', { mode }));
  document.querySelectorAll('[data-key]').forEach(button => button.addEventListener('click', () => send('input', { action: { type: 'key', key: button.dataset.key } })));
  $('text-form').addEventListener('submit', event => { event.preventDefault(); if ($('text').value) send('input', { action: { type: 'text', text: $('text').value } }); });
  const screen = $('screen');
  const context = screen.getContext('2d', { alpha: false });
  const point = event => {
    const rect = screen.getBoundingClientRect();
    return { x: (event.clientX - rect.left) / rect.width * screen.width, y: (event.clientY - rect.top) / rect.height * screen.height };
  };
  const touch = (phase, pos = {}) => send('input', { action: { type: 'pointer', phase, ...pos } });
  const flushMove = () => {
    cancelAnimationFrame(moveFrame);
    if (move) { touch('move', move); move = undefined; }
  };
  const cancelTouch = () => {
    if (pointer === undefined) return;
    pointer = undefined; move = undefined; cancelAnimationFrame(moveFrame); touch('cancel');
  };
  screen.addEventListener('pointerenter', event => {
    if (ready && !busy && event.pointerType === 'mouse') send('hover');
  });
  screen.addEventListener('contextmenu', event => event.preventDefault());
  screen.addEventListener('pointerdown', event => {
    if (!ready || busy || pointer !== undefined || event.button !== 0 || !screen.width) return;
    pointer = event.pointerId; screen.setPointerCapture(pointer); touch('down', point(event));
  });
  screen.addEventListener('pointermove', event => {
    if (event.pointerId !== pointer) return;
    if (!move) moveFrame = requestAnimationFrame(flushMove);
    move = point(event);
  });
  screen.addEventListener('pointerup', event => {
    if (event.pointerId !== pointer) return;
    flushMove(); pointer = undefined; touch('up', point(event));
  });
  for (const type of ['pointercancel', 'lostpointercapture']) screen.addEventListener(type, event => { if (event.pointerId === pointer) cancelTouch(); });
  window.addEventListener('blur', cancelTouch);
  document.addEventListener('visibilitychange', () => { if (document.hidden) cancelTouch(); });
  screen.addEventListener('keydown', event => { const key = { Enter: 'enter', Backspace: 'delete', Escape: 'back' }[event.key]; if (key && ready && !busy) { event.preventDefault(); send('input', { action: { type: 'key', key } }); } });
  window.addEventListener('message', event => {
    const data = event.data;
    if (data.type === 'state') {
      if (data.busy || !data.ready) cancelTouch();
      busy = data.busy; ready = data.ready;
      $('filename').textContent = data.source?.name ?? '选择安装包';
      $('source').textContent = data.source?.display ?? '请选择 APK 文件';
      $('error').hidden = !data.error; $('error').textContent = data.error ?? '';
      $('load').textContent = ready ? '重新安装并启动' : '加载预览';
      $('reload').hidden = !data.source; $('progress-area').hidden = !busy;
      $('status').textContent = ready ? (data.executionMode === 'software' ? '● 软件兼容模式 · 较慢' : '● 硬件加速运行中') : busy ? '● 正在准备' : '○ 等待加载'; $('status').classList.toggle('ready', ready);
      for (const mode of ['phone', 'tablet']) $(mode).setAttribute('aria-pressed', String(data.mode === mode));
      $('device').className = data.mode; $('controls').hidden = !ready;
      if (!ready) { paintedFrame = ++nextFrame; $('device').hidden = true; $('empty').hidden = false; }
      $('app-info').textContent = data.app ? `${data.app.label} · ${data.app.version} · ${data.app.packageName}` : '';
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
    } else if (data.type === 'frame' && ready) {
      const id = ++nextFrame;
      void createImageBitmap(new Blob([data.bytes], { type: 'image/png' })).then(frame => {
        try {
          if (!ready || id <= paintedFrame) return;
          if (screen.width !== data.width) screen.width = data.width;
          if (screen.height !== data.height) screen.height = data.height;
          context.drawImage(frame, 0, 0, screen.width, screen.height); paintedFrame = id;
          $('empty').hidden = true; $('device').hidden = false;
        } finally { frame.close(); }
      }).catch(() => { /* Keep the last complete frame until the next capture. */ });
    }
  });
  window.addEventListener('pagehide', cancelTouch);
  send('ready');
})();
