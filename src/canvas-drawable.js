// Android drawable XML stays data. No element, URL, raw CSS or arbitrary
// SVG from the package is inserted into the document.
module.exports = function drawable(env) {
  'use strict';
  const { color } = env.widgets;
  const trees = new Map(env.data.drawables);
  const attr = (node, k) => node?.attributes['android:' + k] ?? node?.attributes[k];
  function nodeFor(input) {
    const path = env.resource(input);
    return trees.get(path) ?? trees.get('res/' + String(input).replace(/^@/, '') + '.xml');
  }
  function number(node, key, fallback = 0) {
    const text = env.resource(attr(node, key));
    let n = parseFloat(text);
    if (!Number.isFinite(n)) return fallback;
    if (/(?:dp|dip|sp)$/.test(text)) n *= env.density;
    return Math.max(-8192, Math.min(8192, n));
  }
  const alpha = (node, key) => Math.max(0, Math.min(1, number(node, key, 1)));
  const paint = value => color(env.argb(env.resource(value)));
  function render(ref) {
    const root = nodeFor(ref);
    if (!root) return 0;
    const size = root.children.find(n => n.name === 'size') || root;
    const side = k => Math.max(1, Math.min(768, Math.round(number(size, k, 48 * env.density))));
    const width = side('width'), height = side('height');
    env.allocate(width * height * 4);
    const image = document.createElement('canvas');
    image.width = width; image.height = height;
    const ctx = image.getContext('2d');
    let count = 0, length = 0;
    function draw(node, depth) {
      if (!node || depth > 12 || ++count > 256) return;
      const get = k => attr(node, k), n = (k, d) => number(node, k, d);
      const group = () => { for (const child of node.children) draw(child, depth + 1); };
      switch (node.name) {
        case 'vector': {
          const w = n('viewportWidth', width), h = n('viewportHeight', height);
          if (w < .01 || h < .01) return;
          ctx.save();
          ctx.scale(width / w, height / h); ctx.globalAlpha *= alpha(node, 'alpha');
          group(); ctx.restore();
          return;
        }
        case 'group':
          ctx.save();
          ctx.translate(n('translateX') + n('pivotX'), n('translateY') + n('pivotY'));
          ctx.rotate(n('rotation') * Math.PI / 180);
          ctx.scale(n('scaleX', 1), n('scaleY', 1));
          ctx.translate(-n('pivotX'), -n('pivotY'));
          group(); ctx.restore();
          return;
        case 'clip-path':
        case 'path': {
          const path = get('pathData');
          if (!path || (length += path.length) > 32768 || /[^MmLlHhVvCcSsQqTtAaZz\d\s.,Ee+-]/.test(path)) return;
          const shape = new Path2D(path);
          const rule = ['evenOdd', '1'].includes(get('fillType')) ? 'evenodd' : 'nonzero';
          if (node.name === 'clip-path') { ctx.clip(shape, rule); return; }
          if (get('fillColor')) {
            ctx.save(); ctx.fillStyle = paint(get('fillColor'));
            ctx.globalAlpha *= alpha(node, 'fillAlpha');
            ctx.fill(shape, rule); ctx.restore();
          }
          if (get('strokeColor') && n('strokeWidth') > 0) {
            ctx.save(); ctx.strokeStyle = paint(get('strokeColor'));
            ctx.globalAlpha *= alpha(node, 'strokeAlpha');
            ctx.lineWidth = n('strokeWidth');
            ctx.lineCap = ['butt', 'round', 'square'][+get('strokeLineCap')] || get('strokeLineCap') || 'butt';
            ctx.lineJoin = ['miter', 'round', 'bevel'][+get('strokeLineJoin')] || get('strokeLineJoin') || 'miter';
            ctx.stroke(shape); ctx.restore();
          }
          return;
        }
        case 'shape': {
          const item = key => node.children.find(c => c.name === key);
          const solid = item('solid'), stroke = item('stroke'), gradient = item('gradient');
          ctx.save(); ctx.beginPath();
          if (['oval', '1'].includes(get('shape'))) ctx.ellipse(width / 2, height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
          else ctx.roundRect(0, 0, width, height, Math.max(0, number(item('corners'), 'radius')));
          if (solid || gradient) {
            if (solid) ctx.fillStyle = paint(attr(solid, 'color'));
            else {
              const g = ctx.createLinearGradient(0, 0, width, height);
              g.addColorStop(0, paint(attr(gradient, 'startColor')));
              g.addColorStop(1, paint(attr(gradient, 'endColor')));
              ctx.fillStyle = g;
            }
            ctx.fill();
          }
          if (stroke) {
            ctx.lineWidth = Math.max(0, number(stroke, 'width'));
            ctx.strokeStyle = paint(attr(stroke, 'color')); ctx.stroke();
          }
          ctx.restore(); return;
        }
        case 'selector':
          draw(node.children.find(c => !Object.keys(c.attributes).some(k => k.includes('state_'))) || node.children[0], depth + 1);
          return;
        case 'layer-list':
        case 'adaptive-icon':
        case 'inset':
        case 'item':
        case 'foreground':
        case 'background': {
          const target = get('drawable') || get('color');
          if (!target) { group(); return; }
          const fill = env.resource(target);
          if (fill.startsWith('#')) { ctx.fillStyle = paint(fill); ctx.fillRect(0, 0, width, height); }
          else draw(nodeFor(target), depth + 1);
          return;
        }
        default: env.warn('暂不支持此图片资源类型 ' + node.name.slice(0, 60));
      }
    }
    draw(root, 0);
    return { image, width, height };
  }
  env.drawable = render;
  env.background = (style, ref) => {
    style.backgroundImage = '';
    const text = env.resource(ref);
    if (text.startsWith('#') || !ref) { style.backgroundColor = color(env.argb(text)); return; }
    const bitmap = render(ref);
    if (bitmap) {
      const url = bitmap.image.toDataURL();
      env.allocate(url.length * 2);
      style.backgroundImage = 'url("' + url + '")';
      style.backgroundSize = '100% 100%';
    }
  };
  env.extend('Resources Context Activity', (o, name, [ref], m, type, next) => {
    if (name !== 'getDrawable') return next();
    return { ref, bitmap: render(ref) };
  });
  env.api('Drawable VectorDrawable BitmapDrawable', (o, name, a, m, type) => {
    const b = o.bitmap;
    switch (name) {
      case '<init>': o.bitmap = a.at(-1); return;
      case 'getIntrinsicWidth': return b?.width ?? -1;
      case 'getIntrinsicHeight': return b?.height ?? -1;
      case 'getBitmap': return b || 0;
      case 'mutate': return o;
      case 'setBounds': o.bounds = a.length === 4 ? a : [a[0].left, a[0].top, a[0].right, a[0].bottom]; return;
      case 'draw': {
        if (!b) return;
        const [x, y, right, bottom] = o.bounds || [0, 0, b.width, b.height];
        a[0].ctx.drawImage(b.image, x, y, right - x, bottom - y); return;
      }
      default: env.unsupported(type, name);
    }
  });
};
