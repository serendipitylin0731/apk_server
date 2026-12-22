module.exports = function dialogs(env) {
  'use strict';
  const { api, call, unsupported } = env;
  const dialog = document.getElementById('prompt');
  let current;
  function close(o, cancelled = false) {
    if (o !== current) return;
    current = undefined;
    dialog.close(); env.focus();
    if (cancelled && o.cancel) env.enqueue(() => call(o.cancel, 'onCancel', o));
    if (o.dismiss) env.enqueue(() => call(o.dismiss, 'onDismiss', o));
  }
  function show(o) {
    if (current) close(current);
    current = o;
    const title = document.createElement('h2'), footer = document.createElement('footer');
    title.textContent = o.title || '';
    dialog.replaceChildren(title);
    dialog.oncancel = event => { event.preventDefault(); if (o.cancelable !== false) close(o, true); };
    if (o.message) {
      const text = document.createElement('pre'); text.textContent = o.message; dialog.append(text);
    }
    if (o.body) {
      const view = typeof o.body === 'number' ? env.inflate(o.body) : o.body;
      dialog.append(env.widgets.state(view).el);
    }
    o.buttons = new Map();
    for (const [code, option] of [[-3, o.neutral], [-2, o.negative], [-1, o.positive]]) {
      if (!option) continue;
      // Expose the same Button to getButton() and to DOM input. A custom
      // listener takes over dismissal, e.g. when validating an EditText.
      const button = env.widgets.handle('Button');
      o.buttons.set(code, button);
      env.widgets.setText(button, option[0]);
      button.itemClick = async () => {
        if (current !== o) return;
        if (option[1]) await call(option[1], 'onClick', o, code);
        close(o);
      };
      footer.append(button.el);
    }
    dialog.append(footer);
    const input = dialog.querySelector('input');
    if (input) {
      input.setAttribute('aria-label', input.placeholder || o.title || '');
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing && !event.defaultPrevented && o.positive && current === o) {
          event.preventDefault(); o.buttons.get(-1).el.click();
        }
      });
    }
    dialog.showModal();
    if (input) { input.focus(); input.select(); }
    if (o.show) env.enqueue(() => call(o.show, 'onShow', o));
  }
  api('InputFilter$LengthFilter AlertDialog AlertDialog$Builder Dialog DialogInterface MaterialAlertDialogBuilder',
    (o, name, [x, y], m, type) => {
      const value = () => env.widgets.label(x, m.args[0]);
      switch (name) {
        case '<init>': if (type === 'InputFilter$LengthFilter') o.limit = x; return;
        case 'setTitle': o.title = value(); return o;
        case 'setMessage': o.message = value(); return o;
        case 'setView':
        case 'setContentView': o.body = x; return o;
        case 'setCancelable': o.cancelable = !!x; return o;
        case 'setNegativeButton': o.negative = [value(), y]; return o;
        case 'setNeutralButton': o.neutral = [value(), y]; return o;
        case 'setPositiveButton': o.positive = [value(), y]; return o;
        case 'getButton': return o.buttons?.get(x)?.o ?? 0;
        case 'setOnCancelListener': o.cancel = x; return o;
        case 'setOnDismissListener': o.dismiss = x; return o;
        case 'setOnShowListener': o.show = x; return o;
        case 'setIcon': return o;
        case 'show': show(o); return o;
        case 'dismiss': close(o); return;
        case 'cancel': close(o, true); return;
        case 'isShowing': return current === o;
        case 'getWindow':
        case 'create': return o;
        default: unsupported(type, name);
      }
    });
};
