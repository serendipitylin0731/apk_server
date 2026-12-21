module.exports = function dialogs(env) {
  'use strict';
  const { api, call, unsupported } = env;
  const dialog = document.getElementById('prompt');
  function show(o) {
    const title = document.createElement('h2');
    title.textContent = o.title;
    const body = o.body.child, input = body.edit;
    const control = document.createElement(input ? 'input' : 'pre');
    const footer = document.createElement('footer');
    const close = () => { dialog.close(); env.focus(); };
    const confirm = ([, handler]) => {
      if (input) body.text = control.value;
      close();
      if (handler) env.enqueue(() => call(handler, 'onClick', o, -1));
    };
    if (input) {
      control.placeholder = body.hint;
      control.value = body.text;
      control.maxLength = body.limit || 50;
      control.inputMode = body.numeric ? 'numeric' : 'text';
      control.setAttribute('aria-label', body.hint || o.title);
      control.onkeydown = event => {
        if (event.key === 'Enter' && !event.isComposing) {
          event.preventDefault(); confirm(o.positive);
        }
      };
    } else control.textContent = body.text;
    for (const option of [o.negative, o.positive]) {
      if (!option) continue;
      const btn = document.createElement('button');
      btn.textContent = option[0];
      btn.onclick = () => confirm(option);
      footer.append(btn);
    }
    dialog.replaceChildren(title, control, footer);
    dialog.showModal();
    if (input) { control.focus(); control.select(); }
  }
  api('EditText InputFilter$LengthFilter TextView ScrollView FrameLayout AlertDialog AlertDialog$Builder',
    (o, name, a, m, type) => {
      const [x] = a;
      switch (name) {
        case '<init>':
          if (type === 'EditText') o.edit = true;
          if (type === 'InputFilter$LengthFilter') o.limit = x;
          return;
        case 'setTitle': o.title = x; return o;
        case 'setHint': o.hint = x; return;
        case 'setFilters': o.limit = x[0]?.limit; return;
        case 'setInputType': o.numeric = x === 2; return;
        case 'setText': o.text = typeof x === 'string' ? x : x.text; return;
        case 'getText': return o.text;
        case 'setView': o.body = x; return o;
        case 'addView': o.child = x; return;
        case 'setNegativeButton': o.negative = a; return o;
        case 'setPositiveButton': o.positive = a; return o;
        case 'show': show(o); return o;
        case 'dismiss': dialog.close(); return;
        case 'getWindow':
        case 'create': return o;
        case 'setSingleLine':
        case 'setTextSize':
        case 'setSelectAllOnFocus':
        case 'setOnEditorActionListener':
        case 'setPadding':
        case 'setImeOptions':
        case 'requestFocus': return true;
        default: unsupported(type, name);
      }
    });
};
