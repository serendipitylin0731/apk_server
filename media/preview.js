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
  let busy = false, ready = false, pointer, move, moveFrame;
  let nextFrame = 0, paintedFrame = 0;
  const size = n => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + ' GiB' : (n / 1024 ** 2).toFixed(1) + ' MiB';
  const updateControls = () => {
    for (const id of ['load', 'reload', 'choose', 'url', 'phone', 'tablet']) $(id).disabled = busy;
    document.querySelectorAll('#history button').forEach(button => { button.disabled = busy; });
    document.querySelectorAll('#controls button').forEach(element => { element.disabled = busy || !ready; });
  };
  for (const [id, command] of Object.entries({ load: 'load', reload: 'reload', choose: 'choose', url: 'url', cancel: 'cancel', logs: 'logs' })) $(id).addEventListener('click', () => send(command));
  for (const mode of ['phone', 'tablet']) $(mode).addEventListener('click', () => send('mode', { mode }));
  document.querySelectorAll('[data-key]').forEach(button => button.addEventListener('click', () => send('input', { action: { type: 'key', key: button.dataset.key } })));
  const sendText = text => {
    if (!ready || busy || !text) return;
    // 512 full Unicode characters also fit the device transport when every character is a surrogate pair.
    for (const [part] of text.matchAll(/[\s\S]{1,512}/gu)) {
      send('input', { action: { type: 'text', text: part } });
    }
  };
  const screen = $('screen');
  const keyboard = $('device-input');
  const acceptsKeyboard = () => ready && !busy && document.activeElement === keyboard;
  const deviceKeys = new Set(['Backspace', 'Delete', 'Enter', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
  let composing = false;
  keyboard.addEventListener('compositionstart', () => { composing = true; if (acceptsKeyboard()) send('input', { action: { type: 'prepareKeyboard' } }); });
  keyboard.addEventListener('compositionend', event => {
    if (composing && acceptsKeyboard()) sendText(event.data);
    composing = false;
    keyboard.value = '';
  });
  keyboard.addEventListener('input', event => {
    if (composing || event.isComposing) return;
    if (acceptsKeyboard() && !['insertCompositionText', 'insertFromComposition'].includes(event.inputType)) sendText(keyboard.value);
    keyboard.value = '';
  });
  keyboard.addEventListener('keydown', event => {
    if (!acceptsKeyboard() || composing || event.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !deviceKeys.has(event.key)) return;
    event.preventDefault();
    send('input', { action: { type: 'key', key: event.key } });
  });
  keyboard.addEventListener('blur', () => { composing = false; keyboard.value = ''; send('input', { action: { type: 'releaseKeyboard' } }); });
  const context = screen.getContext('2d', { alpha: false });
  let pendingFrame, decoding = false;
  const paintLatest = async () => {
    if (decoding) return;
    decoding = true;
    try {
      while (pendingFrame && ready) {
        const { data, id } = pendingFrame;
        pendingFrame = undefined;
        let image;
        try {
          image = await createImageBitmap(new Blob([data.bytes], { type: 'image/png' }));
          if (!ready || id <= paintedFrame) continue;
          if (screen.width !== data.width) screen.width = data.width;
          if (screen.height !== data.height) screen.height = data.height;
          context.drawImage(image, 0, 0, screen.width, screen.height); paintedFrame = id;
          $('empty').hidden = true; $('device').hidden = false;
        } catch { /* Keep the last complete frame. */ }
        finally { image?.close(); }
      }
    } finally { decoding = false; }
  };
  const point = (event, rect = screen.getBoundingClientRect()) => {
    return { x: (event.clientX - rect.left) / rect.width * screen.width, y: (event.clientY - rect.top) / rect.height * screen.height };
  };
  let wheel, wheelTimer;
  const flushWheel = () => {
    clearTimeout(wheelTimer);
    if (wheel && (wheel.deltaX || wheel.deltaY)) send('input', { action: wheel });
    wheel = undefined;
  };
  screen.addEventListener('wheel', event => {
    if (!ready || busy || pointer !== undefined || event.ctrlKey || event.metaKey) return;
    const rect = screen.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    event.preventDefault();
    // Trackpads use CSS pixels. Some mice use lines or whole pages.
    const mode = event.deltaMode;
    let dx = event.deltaX, dy = event.deltaY;
    if (event.shiftKey && !dx) { dx = dy; dy = 0; }
    if (!wheel) {
      wheel = { type: 'wheel', deltaX: 0, deltaY: 0 };
      wheelTimer = setTimeout(flushWheel, 16);
    }
    Object.assign(wheel, point(event, rect));
    const linePixels = 16;
    wheel.deltaX += dx * (mode === 2 ? rect.width : mode === 1 ? linePixels : 1) * screen.width / rect.width;
    wheel.deltaY += dy * (mode === 2 ? rect.height : mode === 1 ? linePixels : 1) * screen.height / rect.height;
  }, { passive: false });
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
    event.preventDefault();
    flushWheel();
    const rect = screen.getBoundingClientRect();
    // The OS anchors its candidate window to the focused text control.
    keyboard.style.left = (event.clientX - rect.left) + 'px';
    keyboard.style.top = (event.clientY - rect.top) + 'px';
    keyboard.focus({ preventScroll: true });
    pointer = event.pointerId; screen.setPointerCapture(pointer); touch('down', point(event, rect));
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
  const cancelInteraction = () => {
    cancelTouch();
    clearTimeout(wheelTimer); wheel = undefined;
    if (document.activeElement === keyboard) keyboard.blur();
  };
  window.addEventListener('blur', cancelInteraction);
  document.addEventListener('visibilitychange', () => { if (document.hidden) cancelInteraction(); });
  window.addEventListener('message', event => {
    const data = event.data;
    if (data.type === 'state') {
      expand.hidden = !data.ready;
      if (!data.ready) setExpanded(false);
      busy = data.busy; ready = data.ready;
      keyboard.disabled = busy || !ready;
      if (busy || !ready) cancelInteraction();
      $('filename').textContent = data.source?.name ?? '选择安装包';
      $('source').textContent = data.source?.display ?? '请选择 APK 文件';
      $('error').hidden = !data.error; $('error').textContent = data.error ?? '';
      $('load').textContent = ready ? '重新安装并启动' : '加载预览';
      $('reload').hidden = !data.source; $('progress-area').hidden = !busy;
      $('status').textContent = ready ? (data.executionMode === 'software' ? '● 软件兼容模式 · 较慢' : '● 硬件加速运行中') : busy ? '● 正在准备' : '○ 等待加载'; $('status').classList.toggle('ready', ready);
      for (const mode of ['phone', 'tablet']) $(mode).setAttribute('aria-pressed', String(data.mode === mode));
      $('device').className = data.mode; $('controls').hidden = !ready;
      if (!ready) { pendingFrame = undefined; paintedFrame = ++nextFrame; $('device').hidden = true; $('empty').hidden = false; }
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
      pendingFrame = { data, id: ++nextFrame };
      void paintLatest();
    }
  });
  window.addEventListener('pagehide', cancelInteraction);
  send('ready');
})();
