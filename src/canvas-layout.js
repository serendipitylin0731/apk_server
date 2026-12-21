// Resolve Android IDs without copying layout markup into the HTML document.
// Attributes are applied via the same view handles as programmatic creation.
module.exports = function layouts(env) {
  'use strict';
  const { data, widgets: w, bounded, error } = env;
  const trees = new Map(data.layouts), ids = new Map(data.identifiers), keys = new Map([...ids].map(([key, id]) => [id, key]));
  const resources = new Map(Object.entries(data.resources).map(([id, value]) => [Number(id), value]));
  const system = new Map([[0x0104000a, '确定'], [0x01040000, '取消'], [0x01040013, '是'], [0x01040009, '否']]);
  let generated = 0x00f00000;
  const identifier = (value, group = '') => {
    if (typeof value === 'number') return value;
    if (typeof value !== 'string') return 0;
    const name = value.replace(/^@\+?/, '').replace(/^[\w.]+:/, '');
    if (/^(?:0x[0-9a-f]+|\d+)$/i.test(name)) return Number(name);
    if (name.startsWith('id/') && !ids.has(name)) {
      bounded(ids.size, 9000); ids.set(name, ++generated); keys.set(generated, name);
    }
    return ids.get(!name.includes('/') && group ? group + '/' + name : name) ?? 0;
  };
  const resource = env.resource = value => {
    if (typeof value === 'string' && !value.startsWith('@')) return value;
    const id = identifier(value);
    return resources.get(id) ?? system.get(id) ?? '';
  };
  env.resourceArray = value => {
    const items = data.arrays[identifier(value)];
    if (!items) throw error('NotFoundException', '找不到数组资源');
    env.allocate(items.length * 8);
    return items.slice();
  };
  env.argb = value => {
    if (typeof value === 'number') return value;
    let hex = String(value).replace(/^#/, '');
    if (!/^(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(hex)) return 0;
    if (hex.length <= 4) hex = [...hex].map(n => n + n).join('');
    return parseInt(hex.length === 6 ? 'ff' + hex : hex, 16) | 0;
  };
  const dimension = (value, fallback = 0) => {
    const literal = resource(value);
    if (literal === 'match_parent' || literal === 'fill_parent') return -1;
    if (literal === 'wrap_content') return -2;
    const n = parseFloat(literal);
    if (!Number.isFinite(n)) return fallback;
    return Math.round(n * (/(?:dp|dip|sp)$/.test(literal) ? env.density : 1));
  };
  const gravity = value => String(value ?? '').split('|').reduce((n, k) => n | ({
    top: 48, bottom: 80, left: 3, right: 5, center: 17, start: 3, end: 5, center_vertical: 16, center_horizontal: 1
  }[k] ?? Number(k)), 0);
  const yes = v => v === 'true' || +v === 1;
  const attr = (n, k) => n.attributes['android:' + k] ?? n.attributes[k];
  const attributes = new WeakMap(), typed = new WeakMap();
  const attributeSet = node => {
    const result = {};
    attributes.set(result, node);
    return result;
  };
  env.api('AttributeSet', (o, name, [ns, key, fallback], m, type) => {
    const node = attributes.get(o);
    if (!node) throw error('IllegalStateException');
    const entries = Object.entries(node.attributes);
    if (name === 'getAttributeCount') return entries.length;
    if (name === 'getAttributeName') return entries[ns]?.[0].split(':').at(-1) ?? 0;
    const raw = typeof ns === 'number' ? entries[ns]?.[1] :
      node.attributes[(ns === 'http://schemas.android.com/apk/res/android' ? 'android:' : '') + key] ?? node.attributes['app:' + key];
    const value = resource(raw), alt = typeof ns === 'number' ? key : fallback;
    switch (name) {
      case 'getAttributeValue': return raw ?? 0;
      case 'getAttributeBooleanValue': return raw == null ? alt : yes(value);
      case 'getAttributeResourceValue': return identifier(raw) || alt;
      case 'getAttributeIntValue':
      case 'getAttributeFloatValue': return raw == null ? alt : +value;
      case 'getIdAttributeResourceValue': return identifier(attr(node, 'id')) || ns;
      default: env.unsupported(type, name);
    }
  });
  env.extend('Context Activity Resources', (o, name, [set, ids], m, type, next) => {
    if (name !== 'obtainStyledAttributes' && name !== 'obtainAttributes') return next();
    const node = attributes.get(set);
    const list = ids || set;
    bounded(list.length, 512);
    const result = {};
    typed.set(result, Array.from(list, id => node?.attributes[node.attributeIds?.[id]]));
    return result;
  });
  env.api('TypedArray', (o, name, [x, fallback], m, type) => {
    const list = typed.get(o);
    if (!list) throw error('IllegalStateException');
    const raw = list[x], value = resource(raw);
    switch (name) {
      case 'recycle':
      case 'close': typed.delete(o); return;
      case 'length': return list.length;
      case 'hasValue': return raw != null;
      case 'getIndexCount': return list.filter(v => v != null).length;
      case 'getIndex': return list.map((v, i) => v == null ? -1 : i).filter(i => i >= 0)[x] ?? -1;
      case 'getText':
      case 'getString': return raw == null ? 0 : value;
      case 'getBoolean': return raw == null ? fallback : yes(value);
      case 'getResourceId': return identifier(raw) || fallback;
      case 'getColor': return raw == null ? fallback : env.argb(value);
      case 'getInt':
      case 'getInteger':
      case 'getFloat': return raw == null ? fallback : +value;
      case 'getDimension':
      case 'getDimensionPixelOffset':
      case 'getDimensionPixelSize': return dimension(value, fallback);
      default: env.unsupported(type, name);
    }
  });
  function box(n, prefix) {
    const all = dimension(attr(n, prefix));
    const h = dimension(attr(n, prefix + 'Horizontal'), all), v = dimension(attr(n, prefix + 'Vertical'), all);
    return [dimension(attr(n, prefix + 'Start') ?? attr(n, prefix + 'Left'), h), dimension(attr(n, prefix + 'Top'), v),
      dimension(attr(n, prefix + 'End') ?? attr(n, prefix + 'Right'), h), dimension(attr(n, prefix + 'Bottom'), v)];
  }
  function apply(s, n) {
    const get = k => attr(n, k);
    const value = (k, v) => w.property(s, 'set' + k, [v], { args: [] });
    const { el } = s;
    if (s.type === 'RelativeLayout' || s.type === 'ConstraintLayout') env.warn('相对布局和约束布局按近似位置显示。');
    if (get('id')) s.id = identifier(get('id'));
    if (get('orientation') != null) value('Orientation', +(['vertical', '1'].includes(get('orientation'))));
    s.params.width = dimension(get('layout_width'), -2);
    s.params.height = dimension(get('layout_height'), -2);
    s.params.weight = +get('layout_weight') || 0;
    s.params.gravity = gravity(get('layout_gravity'));
    [s.params.leftMargin, s.params.topMargin, s.params.rightMargin, s.params.bottomMargin] = box(n, 'layout_margin');
    const padding = box(n, 'padding');
    if (padding.some(Boolean) || get('padding')) w.property(s, 'setPadding', padding, { args: [] });
    if (get('gravity')) value('Gravity', gravity(get('gravity')));
    if (get('background')) value('BackgroundResource', get('background'));
    if (get('textColor')) value('TextColor', env.argb(resource(get('textColor'))));
    if (get('textSize')) el.style.fontSize = w.px(dimension(get('textSize'), 14));
    if (get('textStyle')) {
      const style = get('textStyle');
      if (style.includes('bold') || +style & 1) el.style.fontWeight = 'bold';
      if (style.includes('italic') || +style & 2) el.style.fontStyle = 'italic';
    }
    if (get('text') != null || n.text.trim()) w.setText(s, resource(get('text') ?? n.text.trim()));
    if (get('hint')) el.placeholder = resource(get('hint'));
    if (get('inputType')) {
      const input = get('inputType');
      w.inputType(s, ({ textPassword: 129, number: 2, numberDecimal: 8194, phone: 3, numberPassword: 18 })[input] ?? +input);
    }
    if (get('maxLength') && s.edit) el.maxLength = Math.max(0, Math.min(32768, +get('maxLength') || 0));
    if (get('checked')) w.checked(s, yes(get('checked')));
    if (get('enabled') != null) value('Enabled', yes(get('enabled')));
    if (get('visibility')) value('Visibility', ({ gone: 8, invisible: 4 })[get('visibility')] ?? (+get('visibility') || 0));
    if (get('contentDescription')) value('ContentDescription', resource(get('contentDescription')));
    if (get('minHeight')) value('MinimumHeight', dimension(get('minHeight')));
    if (get('minWidth')) value('MinimumWidth', dimension(get('minWidth')));
    if (get('max')) value('Max', +get('max'));
    if (get('progress')) value('Progress', +get('progress'));
    if (get('secondaryProgress')) value('SecondaryProgress', +get('secondaryProgress'));
    if (get('entries')) value('Adapter', { items: env.resourceArray(get('entries')) });
    const src = get('src') || n.attributes['app:srcCompat'];
    if (src) w.image(s, src);
    if (get('tag')) s.tag = resource(get('tag'));
    if (get('onClick')) {
      s.onClick = get('onClick'); el.tabIndex = 0; el.style.cursor = 'pointer';
    }
    w.arrange(s);
  }
  function inflate(ref, parent = 0, attach = false) {
    let count = 0;
    function fromLayout(input, target, depth) {
      const path = resource(input) || 'res/' + String(input).replace(/^@/, '') + '.xml';
      const tree = trees.get(path);
      if (!tree) throw error('NotFoundException', '找不到布局资源 ' + (keys.get(input) || input));
      return create(tree, target, depth);
    }
    function create(n, target, depth) {
      bounded(++count, 600); bounded(depth, 36);
      if (n.name === 'include') {
        const included = fromLayout(attr(n, 'layout'), target, depth + 1);
        if (attr(n, 'id') && included !== target) included.id = identifier(attr(n, 'id'));
        return included;
      }
      if (n.name === 'layout') {
        const child = n.children.find(c => c.name !== 'data');
        if (!child) throw error('InflateException');
        return create(child, target, depth + 1);
      }
      if (n.name === 'merge') {
        if (!target) throw error('InflateException', 'merge 需要父容器');
        for (const child of n.children) create(child, target, depth + 1);
        return target;
      }
      const fragment = n.name === 'fragment' || n.name.endsWith('FragmentContainerView');
      const full = fragment ? 'FrameLayout' : n.name === 'view' ? attr(n, 'class') || n.name : n.name;
      const simple = full.split('.').pop();
      const t = data.types.indexOf('L' + full.replaceAll('.', '/') + ';');
      let s;
      if (t >= 0 && data.parents[t] >= 0 && w.typeNames.has(env.base[t])) {
        const o = env.make(t);
        if (env.has(o, '<init>', 2)) env.call(o, '<init>', env.host, attributeSet(n));
        else if (env.has(o, '<init>', 3)) env.call(o, '<init>', env.host, attributeSet(n), 0);
        else env.call(o, '<init>', env.host);
        s = w.state(o);
      } else if (w.typeNames.has(simple)) s = w.handle(simple);
      else {
        env.warn('控件 ' + simple + ' 仅显示子布局。');
        s = w.handle('LinearLayout'); s.vertical = true; s.el.style.flexDirection = 'column';
      }
      apply(s, n);
      if (target) w.add(target, s);
      const name = fragment && (attr(n, 'name') || attr(n, 'class'));
      if (name) env.fragmentFromXml(s, name, attr(n, 'tag'), attributeSet(n));
      for (const child of n.children) {
        if (child.name === 'requestFocus') s.focusPending = true;
        else if (child.name !== 'tag') create(child, s, depth + 1);
      }
      env.maybe(s.o, 'onFinishInflate');
      return s;
    }
    const result = fromLayout(ref, attach && parent ? w.state(parent) : undefined, 0);
    return attach && parent ? parent : result.o;
  }
  env.inflate = inflate;
  env.api('LayoutInflater', (o, name, [x, y, z], m, type) => {
    if (name === 'from' || name === 'cloneInContext') return {};
    if (name === 'inflate') return inflate(x, y, z ?? !!y);
    if (name === 'getContext') return env.host;
    env.unsupported(type, name);
  });
  env.extend('Resources Context Activity', (o, name, [x, y], m, type, next) => {
    const { density, surface } = env;
    switch (name) {
      case 'getIdentifier': return identifier(x, y);
      case 'getResourceEntryName': return keys.get(x)?.split('/')[1] || '';
      case 'getResourceName': return data.packageName + ':' + keys.get(x);
      case 'getText':
      case 'getString': return y ? env.format(resource(x), y) : resource(x);
      case 'getTextArray':
      case 'getStringArray': return env.resourceArray(x);
      case 'getIntArray': return Int32Array.from(env.resourceArray(x), Number);
      case 'getColor': return env.argb(resource(x));
      case 'getBoolean': return yes(resource(x));
      case 'getInteger': return +resource(x);
      case 'getDimensionPixelOffset':
      case 'getDimensionPixelSize':
      case 'getDimension': return dimension(resource(x));
      case 'getDisplayMetrics': return { density, scaledDensity: density, densityDpi: Math.round(density * 160),
        widthPixels: surface.width, heightPixels: surface.height };
      case 'getConfiguration': return { orientation: surface.width > surface.height ? 2 : 1,
        screenWidthDp: Math.round(surface.width / density), screenHeightDp: Math.round(surface.height / density) };
      case 'getLayoutInflater':
      case 'getSystem': return {};
      case 'openRawResource': return env.asset(resource(x)).then(bytes => ({ stream: env.input(bytes) }));
      default: return next();
    }
  });
  env.api('TypedValue', (o, name, [unit, value, metrics], m, type) => {
    if (name === 'applyDimension') return value * (unit === 0 ? 1 : metrics.density);
    env.unsupported(type, name);
  });
  env.extend('AssetManager', (o, name, [path], m, type, next) => {
    if (name === 'open') return next();
    if (name !== 'list') return env.unsupported(type, name);
    const prefix = 'assets/' + (path ? path + '/' : '');
    return [...new Set(data.assets.filter(([file]) => file.startsWith(prefix)).map(([f]) => f.slice(prefix.length).split('/')[0]))];
  });
};
