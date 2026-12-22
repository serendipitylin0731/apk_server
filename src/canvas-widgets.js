// The guest only receives view handles. DOM nodes and event objects stay in
// this adapter, including when a handle crosses an Activity or dialog boundary.
module.exports = function widgets(env) {
  'use strict';
  const { bounded, call, maybe, has, error } = env;
  const states = new WeakMap(), owners = new WeakMap();
  const groups = new Set(['ViewGroup', 'LinearLayout', 'RadioGroup', 'RelativeLayout', 'FrameLayout',
    'ScrollView', 'HorizontalScrollView', 'NestedScrollView', 'CoordinatorLayout', 'ConstraintLayout', 'GridLayout',
    'TableLayout', 'TableRow', 'ListView', 'GridView', 'CardView', 'RecyclerView', 'SwipeRefreshLayout']);
  const aliases = new Map([['AppCompatTextView', 'TextView'], ['MaterialTextView', 'TextView'], ['AppCompatButton', 'Button'],
    ['MaterialButton', 'Button'], ['AppCompatEditText', 'EditText'], ['TextInputEditText', 'EditText'],
    ['AppCompatImageView', 'ImageView'], ['SwitchCompat', 'Switch'], ['MaterialSwitch', 'Switch'],
    ['AppCompatCheckBox', 'CheckBox'], ['AppCompatRadioButton', 'RadioButton'], ['NestedScrollView', 'ScrollView']]);
  const controls = ['View', 'Button', 'EditText', 'TextView', 'AutoCompleteTextView', 'CheckBox', 'CompoundButton',
    'RadioButton', 'Switch', 'ToggleButton', 'ImageView', 'ImageButton', 'ProgressBar', 'SeekBar', 'Space', 'Spinner', 'AdapterView'];
  const names = [...new Set([...controls, ...groups, ...aliases.keys()])];
  const params = ['ViewGroup$MarginLayoutParams', 'WindowManager$LayoutParams', ...[...groups].map(t => t + '$LayoutParams')];
  const container = document.getElementById('widgets');
  const output = document.getElementById('surface');
  const html = tag => document.createElement(tag);
  const px = x => Math.min(32768, Math.max(-32768, Number(x) / env.density || 0)) + 'px';
  const size = n => n === -1 ? '100%' : n == null || n === -2 ? 'auto' : px(n);
  const text = x => x === 0 || x == null ? '' : String(x.text ?? x.integer ?? x);
  const label = (x, type) => type === 'I' ? env.resource(x) : text(x);
  const color = n => '#' + (n & 0xffffff).toString(16).padStart(6, '0') + (n >>> 24).toString(16).padStart(2, '0');
  const event = (fn, kind) => env.enqueue(async () => { await env.withView(fn, '控件操作'); env.invalidate(); }, kind);
  let count = 0, pixels = 0, radio = 0;
  const valueOf = s => s.edit ? s.el.value : s.label?.textContent ?? '';
  function longPress(s, el) {
    let timeout, suppress = false, start;
    const cancel = () => clearTimeout(timeout);
    function dispatch(e, action) {
      if (s.touch && e.isPrimary) {
        const r = el.getBoundingClientRect();
        const data = { x: (e.clientX - r.left) * env.density, y: (e.clientY - r.top) * env.density,
          action, pointer: e.pointerId, time: performance.now() };
        env.enqueue(() => env.withView(() => call(s.touch, 'onTouch', s.o, data), '触摸操作'), action === 2 ? 'move' : '');
      }
    }
    el.onpointerdown = e => {
      if (!e.isPrimary || e.button !== 0) return;
      env.unlockAudio();
      start = [e.clientX, e.clientY]; suppress = false; cancel(); dispatch(e, 0);
      if (s.long) timeout = setTimeout(() => {
        suppress = true;
        event(async () => { suppress = !!(await call(s.long, 'onLongClick', s.o)); });
      }, 500);
    };
    el.onpointermove = e => {
      if (!start) return;
      if (Math.abs(e.clientX - start[0]) + Math.abs(e.clientY - start[1]) > 10) cancel();
      dispatch(e, 2);
    };
    el.onpointerleave = cancel;
    el.onpointercancel = e => { cancel(); start = null; dispatch(e, 3); };
    el.onpointerup = e => { cancel(); start = null; dispatch(e, 1); };
    el.onclick = e => {
      if (s.check && e.target !== s.check) return;
      if (s.click || s.onClick || s.long || s.itemClick) e.stopPropagation();
      if (suppress) { e.preventDefault(); suppress = false; return; }
      if (s.click) event(() => call(s.click, 'onClick', s.o));
      else if (s.onClick) event(() => call(s.host, s.onClick, s.o));
      else if (s.itemClick) event(s.itemClick);
    };
    el.onfocus = () => {
      if (s.selectAll && s.edit) el.select();
      if (s.focus) event(() => call(s.focus, 'onFocusChange', s.o, 1));
    };
    el.onblur = () => { if (s.focus) event(() => call(s.focus, 'onFocusChange', s.o, 0)); };
    el.onkeydown = e => {
      if (e.isComposing) return;
      const code = ({ Enter: 66, Tab: 61, Backspace: 67, Escape: 4 })[e.key] || 0;
      if (s.key) event(() => call(s.key, 'onKey', s.o, code, { key: code, shift: e.shiftKey, action: 0 }));
      if (e.key === 'Enter' && s.editor) {
        e.preventDefault();
        event(() => call(s.editor, 'onEditorAction', s.o, s.ime || 6, 0));
      } else if (e.key === 'Enter' && el.tagName === 'DIV' && (s.click || s.onClick)) el.click();
    };
  }
  function editable(s) {
    return s.editable ??= {
      get text() { return valueOf(s); },
      set text(value) { setText(s, value); }
    };
  }
  function change(s, value) {
    bounded(value.length);
    if (value === s.last) return;
    const old = s.last;
    s.last = value;
    if (s.watchers.size) event(async () => {
      for (const watcher of [...s.watchers]) {
        await maybe(watcher, 'beforeTextChanged', old, 0, old.length, value.length);
        await maybe(watcher, 'onTextChanged', value, 0, old.length, value.length);
        await maybe(watcher, 'afterTextChanged', editable(s));
      }
    });
  }
  function setText(s, value) {
    bounded(value.length);
    if (s.edit) { s.el.value = value.slice(0, s.el.maxLength); change(s, s.el.value); }
    else if (s.label) { s.label.textContent = value; change(s, value); }
  }
  function radioSelection(group, id) {
    const changed = group.selection !== id;
    group.selection = id;
    for (const item of group.children) {
      if (item.type === 'RadioButton') checked(item, id !== -1 && item.id === id, false);
    }
    if (changed && group.change) event(() => call(group.change, 'onCheckedChanged', group.o, id));
  }
  function checked(s, value, notifyGroup = true) {
    if (!s.check) return;
    s.check.checked = value;
    if (s.checked === value) return;
    s.checked = value;
    if (s.change) event(() => call(s.change, 'onCheckedChanged', s.o, +value));
    const group = s.parent;
    if (notifyGroup && group?.type === 'RadioGroup' && s.type === 'RadioButton' && (value || group.selection === s.id)) {
      radioSelection(group, value ? s.id : -1);
    }
  }
  function create(o, raw) {
    if (states.has(o)) return states.get(o);
    bounded(++count, 4096);
    const type = aliases.get(raw) || raw;
    const custom = has(o, 'onDraw', 1) && !groups.has(type);
    const toggle = ['Switch', 'CheckBox', 'CompoundButton', 'RadioButton', 'ToggleButton'].includes(type);
    const edit = type === 'EditText' || type === 'AutoCompleteTextView';
    const button = type === 'Button' || type === 'ImageButton';
    const el = html(custom ? 'canvas' : toggle ? 'label' : button ? 'button' : type === 'Spinner' ? 'select'
      : edit || type === 'SeekBar' ? 'input' : type === 'ProgressBar' ? 'progress' : 'div');
    const s = { o, host: env.host, el, type, custom, edit, id: -1, children: [], watchers: new Set(), last: '',
      params: { width: -2, height: -2 }, checked: false, visibility: 0, enabled: true, gravity: 0, selection: -1 };
    states.set(o, s); owners.set(el, o);
    el.className = 'view';
    el.dataset.widget = type;
    if (custom) {
      el.onpointerdown = el.onpointermove = el.onpointerup = el.onpointercancel = e => {
        if (!e.isPrimary || (e.type === 'pointermove' && !e.buttons)) return;
        if (e.type === 'pointerdown') { el.setPointerCapture(e.pointerId); env.unlockAudio(); }
        const r = el.getBoundingClientRect();
        const action = { pointerdown: 0, pointermove: 2, pointerup: 1, pointercancel: 3 }[e.type];
        const ev = { x: (e.clientX - r.left) * env.density, y: (e.clientY - r.top) * env.density, action, pointer: e.pointerId };
        event(() => env.dispatchTouch(o, ev), action === 2 ? 'move' : '');
      };
      return s;
    }
    longPress(s, el);
    if (groups.has(type)) {
      s.vertical = ['ScrollView', 'RadioGroup', 'TableLayout', 'ListView', 'RecyclerView', 'SwipeRefreshLayout'].includes(type);
      s.layer = ['FrameLayout', 'RelativeLayout', 'ConstraintLayout', 'CardView', 'CoordinatorLayout'].includes(type);
      el.classList.add(s.layer ? 'layer' : 'group');
      if (!s.layer) el.style.flexDirection = s.vertical ? 'column' : 'row';
      if (['ScrollView', 'HorizontalScrollView', 'ListView', 'GridView', 'RecyclerView'].includes(type)) el.style.overflow = 'auto';
      if (type === 'RadioGroup') s.group = 'group' + (++radio);
    } else if (toggle) {
      s.check = html('input'); s.check.type = type === 'RadioButton' ? 'radio' : 'checkbox';
      if (type === 'Switch') s.check.setAttribute('role', 'switch');
      s.label = html('span'); el.append(s.check, s.label);
      s.check.onchange = () => checked(s, s.check.checked);
    } else if (edit) {
      el.maxLength = 32768;
      el.oninput = e => { if (!e.isComposing) change(s, el.value); };
      el.oncompositionend = () => change(s, el.value);
    } else if (type === 'ImageView' || type === 'ImageButton') {
      s.picture = html('canvas');
      s.picture.style.width = '100%'; s.picture.style.height = '100%'; s.picture.style.objectFit = 'contain';
      s.picture.hidden = true; el.append(s.picture);
    } else if (type === 'ProgressBar' || type === 'SeekBar') {
      if (type === 'SeekBar') el.type = 'range';
      el.min = 0; el.max = 100; el.value = 0;
      el.oninput = () => { if (s.progress) event(() => call(s.progress, 'onProgressChanged', o, +el.value, 1)); };
      el.onpointerdown = () => { if (s.progress) event(() => maybe(s.progress, 'onStartTrackingTouch', o)); };
      el.onpointerup = () => { if (s.progress) event(() => maybe(s.progress, 'onStopTrackingTouch', o)); };
    } else if (type === 'Spinner') {
      el.onchange = () => select(s, el.selectedIndex);
    } else s.label = el;
    return s;
  }
  function handle(raw) {
    const t = env.classes.indexOf(raw), o = { t, fields: Object.create(null) };
    return create(o, raw);
  }
  const state = (o, fallback = 'View') => states.get(o) ?? create(o, env.base[o?.t] || fallback);
  function find(s, id) {
    if (!s || id < 0) return 0;
    if (s.id === id) return s.o;
    for (const child of s.children) {
      const obj = find(child, id);
      if (obj) return obj;
    }
    return 0;
  }
  const align = n => n === 1 ? 'center' : n === 5 ? 'end' : 'start';
  function arrange(s) {
    const style = s.el.style, p = s.params, g = p.gravity ?? 0;
    style.width = size(p.width); style.height = size(p.height);
    style.margin = [p.topMargin, p.rightMargin, p.bottomMargin, p.leftMargin].map(px).join(' ');
    style.flexGrow = Math.max(0, Math.min(p.weight || 0, 10000));
    const h = align(g & 7), v = align((g & 112) >> 4);
    style.alignSelf = s.parent?.vertical ? h : v;
    style.justifySelf = h;
    const hor = align(s.gravity & 7), vert = align((s.gravity & 112) >> 4);
    if (groups.has(s.type)) {
      style.alignItems = s.vertical ? hor : vert; style.justifyContent = s.vertical ? vert : hor;
    } else if (s.gravity) {
      style.textAlign = hor;
      if (s.label === s.el) {
        style.display = 'flex'; style.alignItems = vert; style.justifyContent = hor;
      }
    }
    if (!s.parent && s.o === env.view) {
      if (p.width === -2) style.width = '100%';
      if (p.height === -2) style.height = '100%';
    }
  }
  function add(parent, child, p, i) {
    for (let a = parent, d = 0; a; a = a.parent) {
      if (a === child || ++d > 60) throw error('IllegalArgumentException', '视图层次无效');
    }
    if (child.parent) throw error('IllegalStateException', '视图已添加到其他容器');
    if (p) child.params = p;
    if (i == null || i < 0 || i > parent.children.length) i = parent.children.length;
    parent.el.insertBefore(child.el, parent.children[i]?.el ?? null);
    parent.children.splice(i, 0, child); child.parent = parent;
    if (parent.group && child.type === 'RadioButton') {
      child.check.name = parent.group;
      if (child.id === -1) child.id = ++radio;
    }
    arrange(child);
    if (child.checked && parent.group) { child.checked = false; checked(child, true); }
    env.invalidate();
  }
  function remove(parent, i) {
    if (i < 0 || i >= parent.children.length) return;
    const [child] = parent.children.splice(i, 1);
    if (parent.group && parent.selection === child.id) radioSelection(parent, -1);
    child.parent = undefined; child.el.remove();
    env.invalidate();
  }
  function picture(s, bitmap) {
    if (!s.picture) return;
    s.picture.hidden = !bitmap;
    if (!bitmap) return;
    const area = bounded(bitmap.width * bitmap.height, 4194304);
    pixels += area - (s.area || 0); s.area = area;
    bounded(pixels, 8388608);
    s.picture.width = bitmap.width; s.picture.height = bitmap.height;
    s.picture.getContext('2d').drawImage(bitmap.image, 0, 0);
  }
  function image(s, ref) {
    const path = env.resource(ref);
    s.src = path;
    if (!path || !/\.(?:png|webp|jpe?g|gif|bmp)$/i.test(path)) { picture(s, env.drawable(ref)); return; }
    env.enqueue(async () => {
      if (s.src !== path) return;
      try {
        const bitmap = await env.decodeImage(await env.asset(path));
        if (s.src === path) picture(s, bitmap);
        bitmap?.image?.close?.();
      } catch (e) { if (e.javaType !== 'IOException') throw e; }
    });
  }
  function select(s, index) {
    s.selection = index;
    if (s.type === 'Spinner') s.el.selectedIndex = index;
    if (s.selected) event(() => call(s.selected, 'onItemSelected', s.o, s.children[index]?.o || 0, index, BigInt(index)));
  }
  function populate(s) {
    const src = s.adapter;
    if (!src) return;
    const items = src.items;
    const n = bounded(items?.length ?? src.records?.length ?? call(src, 'getCount'), 512);
    if (s.type === 'AutoCompleteTextView' && items) {
      if (!s.suggestions) {
        const list = s.suggestions = html('datalist');
        list.id = 'suggestions-' + (++radio);
        s.el.setAttribute('list', list.id);
        s.el.addEventListener('focus', () => document.body.append(list));
        s.el.addEventListener('blur', () => list.remove());
        s.el.addEventListener('change', () => {
          const i = s.adapter.items.findIndex(v => text(v) === s.el.value);
          if (i >= 0 && s.item) event(() => call(s.item, 'onItemClick', s.o, 0, i, BigInt(i)));
        });
      }
      s.suggestions.replaceChildren(...items.map(item => {
        const option = html('option'); option.value = text(item); return option;
      }));
      if (document.activeElement === s.el) document.body.append(s.suggestions);
      return;
    }
    while (s.children.length) remove(s, s.children.length - 1);
    s.el.replaceChildren();
    for (let i = 0; i < n; i++) {
      const v = items ? handle('TextView') : src.records && !has(src, 'getView', 3)
        ? simpleRow(src, i) : state(call(src, 'getView', i, 0, s.o));
      if (items) setText(v, text(items[i]));
      if (s.type === 'Spinner') {
        const option = html('option'); option.textContent = valueOf(v); s.el.append(option);
        continue;
      }
      if (items || src.records) {
        v.el.style.padding = '12px'; v.params.width = -1;
        v.el.style.borderBottom = '1px solid #0002';
      }
      v.el.tabIndex = 0; v.el.style.cursor = 'pointer';
      v.itemClick = () => {
        if (s.item) return call(s.item, 'onItemClick', s.o, v.o, i, BigInt(i));
        if (has(s.host, 'onListItemClick', 4)) return call(s.host, 'onListItemClick', s.o, v.o, i, BigInt(i));
      };
      add(s, v);
    }
    if (s.type === 'Spinner' && n) select(s, 0);
  }
  env.api(params.join(' '), (o, name, a, m, type) => {
    switch (name) {
      case '<init>':
        if (typeof a[0] === 'object') Object.assign(o, { width: a[0].width, height: a[0].height });
        else {
          [o.width, o.height] = a;
          if (m.args[2] === 'F') o.weight = a[2]; else if (m.args[2] === 'I') o.gravity = a[2];
        }
        return;
      case 'setMargins': [o.leftMargin, o.topMargin, o.rightMargin, o.bottomMargin] = a; return;
      case 'setMarginStart': o.leftMargin = a[0]; return;
      case 'setMarginEnd': o.rightMargin = a[0]; return;
      case 'addRule': o.gravity = (o.gravity || 0) | ({ 11: 5, 12: 80, 13: 17, 14: 1, 15: 16, 21: 5 }[a[0]] || 0); return;
      default: env.unsupported(type, name);
    }
  });
  function simpleRow(o, pos) {
    const item = o.records[pos];
    const row = handle('TextView');
    setText(row, [...new Set(o.from.map(key => text(item.entries.get(key))))].join(' '));
    row.id = o.to[0];
    return row;
  }
  env.api('SimpleAdapter', (o, name, [x, y, layout, from, to], m, type) => {
    switch (name) {
      case '<init>': bounded(from.length, 32); o.records = y.items; o.from = from; o.to = to; return;
      case 'getItem': return o.records[x];
      case 'getView': return simpleRow(o, x).o;
      case 'getCount': return o.records.length;
      default: env.unsupported(type, name);
    }
  });
  env.api('BaseAdapter ArrayAdapter ListAdapter SpinnerAdapter', (o, name, a, m, type) => {
    switch (name) {
      case 'createFromResource': return { items: env.resourceArray(a[1]) };
      case '<init>':
        if (type === 'ArrayAdapter') {
          const last = a.at(-1);
          o.items = Array.isArray(last) ? last.slice() : last?.items ?? [];
        }
        return;
      case 'getCount': return o.items.length;
      case 'getItem': return o.items[a[0]] ?? 0;
      case 'getItemId': return BigInt(a[0]);
      case 'setDropDownViewResource': return;
      case 'add': bounded(o.items.length, 511); o.items.push(a[0]); break;
      case 'remove': if (o.items.includes(a[0])) o.items.splice(o.items.indexOf(a[0]), 1); break;
      case 'clear': o.items.length = 0; break;
      case 'notifyDataSetChanged': break;
      default: env.unsupported(type, name);
    }
    if (o.attached) populate(o.attached);
  });
  function inputType(s, x) {
    const numeric = (x & 15) === 2;
    s.inputType = x;
    s.el.inputMode = numeric ? (x & 8192 ? 'decimal' : 'numeric') : (x & 15) === 3 ? 'tel' : 'text';
    s.el.type = (x & 0xff0) === 128 || (x & 255) === 18 ? 'password' : 'text';
  }
  function property(s, name, a, m, next) {
    const [x, y, z] = a, { el, o, children } = s, style = el.style;
    const first = m.args[0];
    switch (name) {
      case '<init>':
      case 'onAttachedToWindow':
      case 'onDetachedFromWindow':
      case 'onSizeChanged':
      case 'onFinishInflate':
      case 'setSaveEnabled':
      case 'setImportantForAccessibility':
      case 'setKeepScreenOn':
      case 'setOnApplyWindowInsetsListener':
      case 'setSystemUiVisibility':
      case 'setFocusableInTouchMode':
      case 'setWillNotDraw':
      case 'setMovementMethod':
      case 'setEllipsize':
      case 'setIncludeFontPadding':
      case 'setClipToPadding':
      case 'setClipChildren':
      case 'setContentDescriptionForAccessibility':
      case 'setNestedScrollingEnabled':
      case 'setHorizontalScrollBarEnabled':
      case 'setVerticalScrollBarEnabled':
      case 'setFillViewport':
      case 'setLayerType':
      case 'setOverScrollMode':
      case 'onDraw': return;
      case 'getResources': return {};
      case 'getContext': return s.host || env.host;
      case 'setLayoutParams': s.params = x; arrange(s); env.invalidate(); return;
      case 'getLayoutParams': return s.params;
      case 'setOrientation': s.vertical = x === 1; style.flexDirection = s.vertical ? 'column' : 'row'; arrange(s); return;
      case 'getOrientation': return +s.vertical;
      case 'setGravity': s.gravity = x; arrange(s); return;
      case 'setPadding':
      case 'setPaddingRelative': s.padding = a; style.padding = [y, a[2], a[3], x].map(px).join(' '); return;
      case 'getPaddingLeft': return s.padding?.[0] || 0;
      case 'getPaddingTop': return s.padding?.[1] || 0;
      case 'getPaddingRight': return s.padding?.[2] || 0;
      case 'getPaddingBottom': return s.padding?.[3] || 0;
      case 'addView': {
        const index = m.args[1] === 'I' && a.length === 2 || m.args[2]?.startsWith('L') ? y : undefined;
        const p = m.args[1]?.startsWith('L') ? y : m.args[2]?.startsWith('L') ? z : a.length === 3 ? { width: y, height: z } : undefined;
        add(s, state(x), p, index); return;
      }
      case 'removeView': remove(s, children.indexOf(states.get(x))); return;
      case 'removeViewAt': remove(s, x); return;
      case 'removeAllViews': while (children.length) remove(s, children.length - 1); return;
      case 'getParent': return s.parent?.o ?? (o === env.view ? {} : 0);
      case 'getChildCount': return children.length;
      case 'getChildAt': return children[x]?.o || 0;
      case 'indexOfChild': return children.indexOf(states.get(x));
      case 'setId': s.id = x; return;
      case 'getId': return s.id;
      case 'findViewById':
      case 'requireViewById': return find(s, x);
      case 'getRootView': return env.view;
      case 'setTag': if (a.length === 1) s.tag = x; else { s.tags ??= new Map(); bounded(s.tags.size, 256); s.tags.set(x, y); } return;
      case 'getTag': return (a.length ? s.tags?.get(x) : s.tag) ?? 0;
      case 'setText': setText(s, label(x, first)); return;
      case 'setError': el.setCustomValidity?.(text(x)); if (x) env.note(text(x)); return;
      case 'getText':
      case 'getEditableText': return s.edit && (name === 'getEditableText' || m.result === 'Landroid/text/Editable;') ? editable(s) : valueOf(s);
      case 'append': setText(s, valueOf(s) + text(x)); return;
      case 'length': return valueOf(s).length;
      case 'setHint': el.placeholder = label(x, first); return;
      case 'getHint': return el.placeholder || '';
      case 'setFilters': el.maxLength = Math.min(x[0]?.limit || 32768, 32768); return;
      case 'setInputType':
      case 'setRawInputType': inputType(s, x); return;
      case 'getInputType': return s.inputType ?? 1;
      case 'setImeOptions': s.ime = x; return;
      case 'setSingleLine': style.whiteSpace = x === 0 ? 'pre-wrap' : 'nowrap'; return;
      case 'setMaxLines': style.overflow = 'hidden'; style.maxHeight = Math.max(1, x) * 1.6 + 'em'; return;
      case 'setLines': style.height = Math.max(1, x) * 1.6 + 'em'; return;
      case 'setTextSize': style.fontSize = first === 'I' && x === 0 ? px(y) : Math.min(512, y ?? x) + 'px'; return;
      case 'getTextSize': return parseFloat(getComputedStyle(el).fontSize) * env.density;
      case 'setTypeface': style.fontWeight = x === 'DEFAULT_BOLD' || (y & 1) ? '700' : '400'; style.fontStyle = y & 2 ? 'italic' : ''; return;
      case 'setAllCaps': style.textTransform = x ? 'uppercase' : 'none'; return;
      case 'setTextColor': style.color = color(x.color ?? x); return;
      case 'setBackgroundColor': style.backgroundColor = color(x); return;
      case 'setBackground':
      case 'setBackgroundDrawable':
        if (x?.ref) env.background(style, x.ref);
        else { style.backgroundImage = ''; style.backgroundColor = color(x?.color ?? 0); }
        return;
      case 'setBackgroundResource': env.background(style, x); return;
      case 'setTextAlignment': style.textAlign = ({ 4: 'center', 3: 'end', 6: 'end' })[x] || 'start'; return;
      case 'setElevation': style.boxShadow = '0 1px ' + px(x) + ' #0003'; return;
      case 'setAlpha': style.opacity = x; return;
      case 'getAlpha': return +(style.opacity || 1);
      case 'setMinimumWidth':
      case 'setMinWidth': style.minWidth = px(x); return;
      case 'setMinimumHeight':
      case 'setMinHeight': style.minHeight = px(x); return;
      case 'setWidth': style.width = px(x); return;
      case 'setHeight': style.height = px(x); return;
      case 'setVisibility': s.visibility = x; el.hidden = x === 8; style.visibility = x === 4 ? 'hidden' : ''; return;
      case 'getVisibility': return s.visibility;
      case 'isShown': return !env.hidden() && s.visibility === 0 && (el.isConnected || env.view === o);
      case 'setEnabled': s.enabled = !!x; (s.check || el).disabled = !x; el.setAttribute('aria-disabled', String(!x)); return;
      case 'isEnabled': return s.enabled;
      case 'setClickable':
      case 'setFocusable': el.tabIndex = x ? 0 : -1; return;
      case 'requestFocus': if (el.isConnected) el.focus(); else s.focusPending = true; return true;
      case 'clearFocus': el.blur(); return;
      case 'hasFocus':
      case 'isFocused': return el === document.activeElement;
      case 'setSelectAllOnFocus': s.selectAll = !!x; return;
      case 'selectAll': el.select?.(); return;
      case 'getSelectionStart': return el.selectionStart;
      case 'getSelectionEnd': return el.selectionEnd;
      case 'setSelection': if (s.edit) el.setSelectionRange(x, y ?? x); else select(s, x); return;
      case 'setOnClickListener': s.click = x; el.style.cursor = x ? 'pointer' : ''; el.tabIndex = x ? 0 : -1; return;
      case 'setOnLongClickListener': s.long = x; return;
      case 'setOnTouchListener': s.touch = x; return;
      case 'setOnFocusChangeListener': s.focus = x; return;
      case 'setOnEditorActionListener': s.editor = x; return;
      case 'setOnKeyListener': s.key = x; return;
      case 'setOnCheckedChangeListener': s.change = x; return;
      case 'setOnSeekBarChangeListener': s.progress = x; return;
      case 'setOnItemClickListener': s.item = x; return;
      case 'setOnItemSelectedListener': s.selected = x; if (s.selection >= 0) select(s, s.selection); return;
      case 'setAdapter':
        if (s.adapter) s.adapter.attached = undefined;
        s.adapter = x;
        if (x) { x.attached = s; populate(s); }
        else if (s.edit) s.suggestions?.replaceChildren();
        else { while (children.length) remove(s, 0); el.replaceChildren(); }
        return;
      case 'setTextFilterEnabled': return;
      case 'getItemAtPosition': return s.adapter?.records?.[x] ?? s.adapter?.items?.[x] ?? maybe(s.adapter, 'getItem', x) ?? 0;
      case 'getAdapter': return s.adapter || 0;
      case 'getSelectedItemPosition': return s.selection;
      case 'getSelectedItem': return s.adapter?.items?.[s.selection] || 0;
      case 'addTextChangedListener': bounded(s.watchers.size, 31); s.watchers.add(x); return;
      case 'removeTextChangedListener': s.watchers.delete(x); return;
      case 'setChecked': checked(s, !!x); return;
      case 'toggle': checked(s, !s.checked); return;
      case 'isChecked': return s.checked;
      case 'check':
      case 'clearCheck': radioSelection(s, x ?? -1); return;
      case 'getCheckedRadioButtonId': return s.selection;
      case 'incrementProgressBy':
      case 'setProgress':
        el.value = Math.max(+el.min || 0, Math.min(+el.max, name === 'setProgress' ? x : +el.value + x));
        if (s.progress) event(() => call(s.progress, 'onProgressChanged', o, +el.value, 0));
        return;
      case 'getProgress': return +el.value;
      case 'incrementSecondaryProgressBy':
      case 'setSecondaryProgress':
        s.secondary = Math.max(0, Math.min(+el.max, name === 'setSecondaryProgress' ? x : (s.secondary || 0) + x));
        style.setProperty('--secondary', s.secondary / Math.max(1, +el.max) * 100 + '%');
        return;
      case 'getSecondaryProgress': return s.secondary || 0;
      case 'setMax': el.max = x; return;
      case 'getMax': return +el.max;
      case 'setMin': el.min = x; return;
      case 'setIndeterminate': if (x) el.removeAttribute('value'); return;
      case 'setImageResource': image(s, x); return;
      case 'setImageDrawable':
        if (x?.ref && !x?.bitmap) image(s, x.ref);
        else { s.src = ''; picture(s, x?.bitmap); }
        return;
      case 'setImageBitmap': s.src = ''; picture(s, x); return;
      case 'setScaleType': if (s.picture) s.picture.style.objectFit = x === 'CENTER_CROP' ? 'cover' : 'contain'; return;
      case 'setAdjustViewBounds': return;
      case 'setContentDescription': el.setAttribute('aria-label', text(x)); return;
      case 'getContentDescription': return el.getAttribute('aria-label') || '';
      case 'getLeft': return Math.round(el.offsetLeft * env.density);
      case 'getTop': return Math.round(el.offsetTop * env.density);
      case 'getMeasuredWidth':
      case 'getWidth': return env.view === o && s.custom ? env.surface.width : Math.round(el.offsetWidth * env.density);
      case 'getMeasuredHeight':
      case 'getHeight': return env.view === o && s.custom ? env.surface.height : Math.round(el.offsetHeight * env.density);
      case 'scrollTo':
      case 'smoothScrollTo': el.scrollTo({ left: x / env.density, top: y / env.density, behavior: name === 'scrollTo' ? 'instant' : 'smooth' }); return;
      case 'getScrollY': return Math.round(el.scrollTop * env.density);
      case 'getScrollX': return Math.round(el.scrollLeft * env.density);
      case 'performClick': if (s.click) event(() => call(s.click, 'onClick', o)); return !!s.click;
      case 'setSelected': s.selectedState = !!x; return;
      case 'isSelected': return s.selectedState;
      case 'onTouchEvent': return false;
      case 'post':
      case 'postDelayed':
      case 'postOnAnimation':
      case 'removeCallbacks': return env.post(name, x, y);
      case 'requestLayout':
      case 'postInvalidate':
      case 'invalidate':
      case 'postInvalidateOnAnimation': env.invalidate(); return;
      case 'postInvalidateDelayed': env.invalidate(Number(x)); return;
      default: return next();
    }
  }
  env.extend(names.join(' '), (o, name, a, m, type, next) => {
    if (name === 'generateViewId') return ++radio;
    if (name === 'inflate') return env.inflate(a[1], a[2], !!a[2]);
    if (!o || (type === 'View' && !states.has(o) && o.t === undefined)) return next();
    return property(state(o, type), name, a, m, next);
  });
  env.dispatchTouch = async (o, ev) => {
    const s = states.get(o);
    if (s?.touch && await call(s.touch, 'onTouch', o, ev)) return;
    if (await maybe(o, 'onTouchEvent', ev)) return;
    if (ev.action === 1 && s?.click) return call(s.click, 'onClick', o);
  };
  env.mount = (o, params) => {
    const s = state(o);
    if (params) s.params = params;
    env.view = o; env.drawing = s.custom;
    output.hidden = !s.custom; container.hidden = s.custom;
    container.replaceChildren(...(s.custom ? [] : [s.el]));
    if (s.custom) env.focus();
    else {
      arrange(s);
      for (const node of s.el.querySelectorAll('.view')) {
        if (states.get(owners.get(node))?.focusPending) { node.focus(); break; }
      }
    }
    env.invalidate();
  };
  async function sized(s, width, height) {
    if (s.width !== width || s.height !== height) {
      const previous = [s.width || 0, s.height || 0];
      s.width = width; s.height = height;
      await maybe(s.o, 'onSizeChanged', width, height, ...previous);
    }
  }
  env.drawViews = async () => {
    const root = state(env.view);
    if (env.drawing) return sized(root, env.surface.width, env.surface.height);
    let area = 0;
    for (const el of container.querySelectorAll('canvas.view')) {
      const s = states.get(owners.get(el));
      const width = Math.round(el.clientWidth * env.density), height = Math.round(el.clientHeight * env.density);
      if (!width || !height || !s) continue;
      bounded(area += width * height, 3000000);
      if (el.width !== width || el.height !== height) { el.width = width; el.height = height; }
      await sized(s, width, height);
      const ctx = el.getContext('2d'); ctx.reset();
      await call(s.o, 'onDraw', { ctx, depth: 0 });
    }
  };
  env.viewType = (o, name) => {
    const s = states.get(o);
    if (!s) return false;
    if (name === 'View' || name === s.type) return true;
    if (name === 'ViewGroup') return groups.has(s.type);
    if (name === 'TextView') return !!(s.edit || s.check || s.type === 'Button');
    if (name === 'CompoundButton') return !!s.check;
    if (name === 'ImageView') return !!s.picture;
    return false;
  };
  env.api('ViewBindings', (o, name, [root, id], m, type) => {
    if (name === 'findChildViewById') return find(state(root), id);
    env.unsupported(type, name);
  });
  env.widgets = { state, handle, find, add, remove, arrange, setText, checked, image, inputType, property,
    label, text, px, color, typeNames: new Set(names), current: () => owners.get(document.activeElement) || 0 };
};
