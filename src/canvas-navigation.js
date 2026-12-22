// Only precompiled Activity documents from the extension may be mounted.
// Keep the caller alive for back navigation, cap the number of nested pages,
// and relay resource requests to the original APK's existing session.
module.exports = function navigation(env) {
  'use strict';
  let active;
  env.level = 0;
  env.childVisible = visible => active?.port.postMessage({ visible });
  env.childMemory = memory => active?.port.postMessage({ memory });
  env.navigate = async (name, intent, result) => {
    if (active) return;
    if (env.level >= 2) { env.note('已达到嵌套页面上限，请从页面列表单独打开。'); return; }
    env.note('正在打开 ' + name.split('.').pop() + '…');
    try {
      const doc = await env.request('entry', name);
      if (!doc?.page) { env.note(doc?.error || '目标页面不支持轻量预览。'); return; }
      await env.lifecycle(env.host, 'onPause');
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.id = 'activity'; frame.title = name;
      const back = document.createElement('button');
      back.id = 'close-activity'; back.textContent = '‹ 返回'; back.setAttribute('aria-label', '返回上一页');
      const { port1, port2 } = new MessageChannel();
      const entry = active = { port: port1 };
      env.covered = true;
      const close = (code, data) => {
        if (entry !== active) return;
        active = undefined; env.covered = false;
        port1.close(); frame.remove(); back.remove();
        env.enqueue(async () => {
          await env.restore();
          await result(code, data);
          if (!env.hidden()) await env.lifecycle(env.host, 'onResume');
          env.focus(); env.invalidate();
        });
      };
      back.onclick = () => close(0);
      port1.onmessage = async ({ data }) => {
        if (active !== entry) return;
        if (data.type === 'finish') { close(data.code, data.intent); return; }
        if (data.type === 'diagnostic') { env.warn(String(data.message).slice(0, 180)); return; }
        const { id, action, value } = data;
        if (!Number.isSafeInteger(id) || !['read', 'entry', 'restore', 'save', 'images', 'memory'].includes(action)) return;
        try {
          const response = await env.request(action, value);
          if (active === entry) port1.postMessage({ id, status: 200, body: JSON.stringify(response) });
        } catch { port1.postMessage({ id, status: 400, body: 'null' }); }
      };
      frame.addEventListener('load', () => {
        if (active !== entry) return;
        frame.contentWindow.postMessage({ type: 'apkPreview.canvas', level: env.level + 1, intent }, '*', [port2]);
        frame.focus();
      }, { once: true });
      frame.srcdoc = doc.page;
      document.body.append(frame, back);
      await env.lifecycle(env.host, 'onStop');
    } catch (e) {
      env.note('无法在轻量预览中打开目标页面。');
      env.warn(e.message ?? '目标页面无法打开。');
    }
  };
};
