// Android drawing primitives mapped to a browser 2D context. The APK owns
// the draw order, coordinates, typography, hit testing and animation timing.
module.exports = function graphics(env) {
  'use strict';
  const { api, unsupported } = env;
  let probe;
  const font = p => (p.face || '500') + ' ' + Math.min(1024, Math.max(.5, p.size)) +
    'px ' + (p.face === 'normal' ? 'AppTitle, ' : '') + 'system-ui, "Microsoft YaHei", sans-serif';
  const rgb = n => '#' + (n & 0xffffff).toString(16).padStart(6, '0');
  const rgba = n => rgb(n) + (n >>> 24).toString(16).padStart(2, '0');
  api('Color', (o, name, a, m) => {
    const [x, y, z, w] = m.args[0] === 'F' ? a.map(n => Math.round(255 * n)) : a;
    switch (name) {
      case 'rgb': return 0xff000000 | x << 16 | y << 8 | z;
      case 'argb': return x << 24 | y << 16 | z << 8 | w;
      case 'alpha': return x >>> 24;
      case 'red': return x >>> 16 & 255;
      case 'green': return x >>> 8 & 255;
      case 'blue': return x & 255;
      case 'parseColor': {
        const names = new Map(Object.entries({ black: '#000000', white: '#ffffff', gray: '#888888', grey: '#888888',
          red: '#ff0000', green: '#00ff00', blue: '#0000ff', yellow: '#ffff00', transparent: '#00000000',
          magenta: '#ff00ff', cyan: '#00ffff', darkgray: '#444444', lightgray: '#cccccc' }));
        const value = names.get(x.toLowerCase()) || x;
        if (!/^#(?:[a-fA-F0-9]{6}|[a-fA-F0-9]{8})$/.test(value)) throw env.error('IllegalArgumentException');
        return env.argb(value);
      }
      default: unsupported('Color', name);
    }
  });
  api('ColorDrawable ColorStateList', (o, name, [x], m, type) => {
    if (name === '<init>' || name === 'setColor') o.color = x ?? 0;
    else if (name === 'getColor' || name === 'getDefaultColor') return o.color;
    else if (name === 'valueOf') return { color: x };
    else unsupported(type, name);
  });
  api('Typeface', (o, name, [family, value]) => {
    if (name === 'create') return value === 1 ? '700' : '500';
    if (name === 'defaultFromStyle') return family === 1 ? '700' : '500';
    if (name !== 'createFromAsset') unsupported('Typeface', name);
    return env.asset('assets/' + value).then(async bytes => {
      const face = new FontFace('AppTitle', bytes);
      document.fonts.add(await face.load());
      return 'normal';
    });
  });
  api('Rect RectF', (o, name, [x = 0, y = 0, z = 0, w = 0], m, type) => {
    switch (name) {
      case '<init>':
      case 'set':
        if (typeof x === 'object') { o.left = x.left; o.top = x.top; o.right = x.right; o.bottom = x.bottom; return; }
        o.left = x; o.top = y; o.right = z; o.bottom = w; return;
      case 'isEmpty': return o.left >= o.right || o.top >= o.bottom;
      case 'setEmpty': o.left = o.top = o.right = o.bottom = 0; return;
      case 'inset': o.left += x; o.right -= x; o.top += y; o.bottom -= y; return;
      case 'exactCenterX':
      case 'centerX': return (o.left + o.right) / 2;
      case 'exactCenterY':
      case 'centerY': return (o.top + o.bottom) / 2;
      case 'width': return o.right - o.left;
      case 'height': return o.bottom - o.top;
      case 'contains':
      case 'intersects':
      case 'intersect':
      case 'setIntersect': {
        const pair = name === 'setIntersect' || !o;
        const a = pair ? x : o;
        if (name === 'contains' && typeof x !== 'object' && m.args.length === 2) {
          return x >= a.left && x < a.right && y >= a.top && y < a.bottom;
        }
        const b = pair ? y : typeof x === 'object' ? x : { left: x, top: y, right: z, bottom: w };
        if (name === 'contains') return a.left < a.right && a.top < a.bottom &&
          a.left <= b.left && a.top <= b.top && a.right >= b.right && a.bottom >= b.bottom;
        if (!(a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom)) return false;
        if (name !== 'intersects') {
          o.left = Math.max(a.left, b.left); o.top = Math.max(a.top, b.top);
          o.right = Math.min(a.right, b.right); o.bottom = Math.min(a.bottom, b.bottom);
        }
        return true;
      }
      case 'offset': o.left += x; o.top += y; o.right += x; o.bottom += y; return;
      default: unsupported(type, name);
    }
  });
  api('Path', (o, name, a) => {
    if (o.path && name !== 'reset' && name !== 'rewind') env.bounded(++o.segments, 32768);
    switch (name) {
      case '<init>':
      case 'reset':
      case 'rewind': o.path = new Path2D(); o.segments = 0; return;
      case 'addRect': {
        const [x, y, z, w] = a;
        if (typeof x === 'number') o.path.rect(x, y, z - x, w - y);
        else o.path.rect(x.left, x.top, x.right - x.left, x.bottom - x.top);
        return;
      }
      case 'addCircle': o.path.arc(a[0], a[1], Math.max(0, a[2]), 0, Math.PI * 2); return;
      case 'close': o.path.closePath(); return;
      case 'moveTo': o.path.moveTo(...a); return;
      case 'lineTo': o.path.lineTo(...a); return;
      case 'cubicTo': o.path.bezierCurveTo(...a); return;
      case 'quadTo': o.path.quadraticCurveTo(...a); return;
      default: unsupported('Path', name);
    }
  });
  api('LinearGradient', (o, name, a) => {
    o.points = a.slice(0, 4);
    o.colors = typeof a[4] === 'number' ? a.slice(4, 6) : a[4];
    o.stops = typeof a[4] === 'number' ? null : a[5];
    env.bounded(o.colors.length, 256);
  });
  api('Paint Paint$FontMetrics', (o, name, [x], m, type) => {
    switch (name) {
      case '<init>': Object.assign(o, { color: 0xff000000, alpha: 1, size: 16, width: 1, align: 'left' }); return;
      case 'setColor': o.color = x; o.alpha = (x >>> 24) / 255; return;
      case 'setAlpha': o.alpha = Math.min(255, Math.max(0, x)) / 255; return;
      case 'setStyle': o.stroke = x === 'STROKE'; o.both = x === 'FILL_AND_STROKE'; return;
      case 'getStyle': return o.stroke ? 'STROKE' : o.both ? 'FILL_AND_STROKE' : 'FILL';
      case 'getColor': return (o.color & 0xffffff) | Math.round(o.alpha * 255) << 24;
      case 'getAlpha': return Math.round(o.alpha * 255);
      case 'getTextSize': return o.size;
      case 'getStrokeWidth': return o.width;
      case 'setAntiAlias':
      case 'setFilterBitmap':
      case 'setDither':
      case 'setSubpixelText': return;
      case 'setFakeBoldText': o.face = x ? '700' : '400'; return;
      case 'setStrokeWidth': o.width = x; return;
      case 'setStrokeJoin': o.join = x === 'ROUND' ? 'round' : 'miter'; return;
      case 'setStrokeCap': o.cap = x === 'ROUND' ? 'round' : 'butt'; return;
      case 'setShader': o.shader = x; return x;
      case 'setTextAlign': o.align = x === 'CENTER' ? 'center' : x === 'RIGHT' ? 'right' : 'left'; return;
      case 'setTextSize': o.size = x; return;
      case 'setTypeface': o.face = x === 'DEFAULT_BOLD' ? '700' : x; return x;
      case 'measureText':
        probe ??= document.createElement('canvas').getContext('2d');
        probe.font = font(o); return probe.measureText(x).width;
      case 'ascent': return -.82 * o.size;
      case 'descent': return .22 * o.size;
      case 'getFontMetrics':
        if (!x) return { ascent: -.82 * o.size, descent: .22 * o.size, top: -o.size, bottom: .25 * o.size };
        x.ascent = -.82 * o.size; x.descent = .22 * o.size;
        return x.descent - x.ascent;
      default: unsupported(type, name);
    }
  });
  function apply(ctx, p, text) {
    let style = rgb(p.color);
    if (p.shader) {
      const { points, colors, stops } = p.shader;
      style = ctx.createLinearGradient(...points);
      for (let i = 0; i < colors.length; i++) {
        const t = stops ? env.float(stops[i]) : i / (colors.length - 1);
        style.addColorStop(Math.min(1, Math.max(0, t)), rgba(colors[i]));
      }
    }
    ctx.globalAlpha = p.alpha;
    ctx.fillStyle = ctx.strokeStyle = style;
    ctx.lineWidth = p.width || 1;
    ctx.lineJoin = p.join || 'miter';
    ctx.lineCap = p.cap || 'butt';
    if (text) { ctx.font = font(p); ctx.textAlign = p.align; }
  }
  api('Canvas', (o, name, a) => {
    const [x, y, z, w, rx] = a, ctx = o.ctx, p = a.at(-1);
    switch (name) {
      case '<init>': o.ctx = x.image.getContext('2d'); return;
      case 'save': ctx.save(); o.depth = (o.depth || 0) + 1; return env.bounded(o.depth, 128);
      case 'getWidth': return ctx.canvas.width;
      case 'getHeight': return ctx.canvas.height;
      case 'getSaveCount': return (o.depth || 0) + 1;
      case 'restoreToCount':
        if (x < 1 || x > (o.depth || 0) + 1) throw env.error('IllegalArgumentException');
        while (o.depth >= x) { ctx.restore(); o.depth--; }
        return;
      case 'restore': if (o.depth > 0) { ctx.restore(); o.depth--; } return;
      case 'clipRect':
        ctx.beginPath();
        if (typeof x === 'number') ctx.rect(x, y, z - x, w - y);
        else ctx.rect(x.left, x.top, x.right - x.left, x.bottom - x.top);
        ctx.clip(); return true;
      case 'clipPath': ctx.clip(x.path); return true;
      case 'translate': ctx.translate(x, y); return;
      case 'rotate': ctx.translate(y || 0, z || 0); ctx.rotate(x * Math.PI / 180); ctx.translate(-y || 0, -z || 0); return;
      case 'scale':
        if (z !== undefined) ctx.translate(z, w);
        ctx.scale(x, y);
        if (z !== undefined) ctx.translate(-z, -w);
        return;
      case 'drawARGB':
      case 'drawRGB':
      case 'drawColor':
      case 'drawPaint':
        ctx.save();
        if (name === 'drawPaint') apply(ctx, p);
        else {
          ctx.globalAlpha = 1;
          if (name === 'drawColor' && y === 'CLEAR') { ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height); ctx.restore(); return; }
          ctx.fillStyle = rgba(name === 'drawColor' ? x : name === 'drawRGB'
            ? 0xff000000 | x << 16 | y << 8 | z : x << 24 | y << 16 | z << 8 | w);
        }
        ctx.resetTransform(); ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height); ctx.restore();
        return;
      case 'drawBitmap': {
        ctx.globalAlpha = p ? p.alpha : 1;
        if (typeof z === 'number') { ctx.drawImage(x.image, y, z); return; }
        const width = z.right - z.left, height = z.bottom - z.top;
        if (y) ctx.drawImage(x.image, y.left, y.top, y.right - y.left, y.bottom - y.top, z.left, z.top, width, height);
        else ctx.drawImage(x.image, z.left, z.top, width, height);
        return;
      }
    }
    if (!p || typeof p !== 'object') unsupported('Canvas', name);
    apply(ctx, p, name === 'drawText');
    ctx.beginPath();
    switch (name) {
      case 'drawText': {
        const [text, left, baseline] = a.length === 4 ? [x, y, z] : [x.slice(y, z), w, rx];
        const str = text instanceof Uint16Array ? new TextDecoder('utf-16le').decode(text) : text?.text ?? String(text);
        if (p.stroke || p.both) ctx.strokeText(str, left, baseline);
        if (!p.stroke) ctx.fillText(str, left, baseline);
        return;
      }
      case 'drawPoint': ctx.arc(x, y, Math.max(.5, p.width / 2), 0, Math.PI * 2); ctx.fill(); return;
      case 'drawOval':
      case 'drawArc':
      case 'drawRect':
      case 'drawRoundRect': {
        const [l, t, r, b, first, second, useCenter] = typeof x === 'number' ? a : [x.left, x.top, x.right, x.bottom, ...a.slice(1)];
        if (r <= l || b <= t) return;
        if (name === 'drawRect') ctx.rect(l, t, r - l, b - t);
        else if (name === 'drawRoundRect') ctx.roundRect(l, t, r - l, b - t, { x: Math.max(0, first), y: Math.max(0, second) });
        else {
          const cx = (l + r) / 2, cy = (t + b) / 2, arc = name === 'drawArc';
          if (arc && useCenter) ctx.moveTo(cx, cy);
          const start = arc ? first * Math.PI / 180 : 0, sweep = arc ? second * Math.PI / 180 : Math.PI * 2;
          ctx.ellipse(cx, cy, (r - l) / 2, (b - t) / 2, 0, start, start + sweep, sweep < 0);
          if (arc && useCenter) ctx.closePath();
        }
        break;
      }
      case 'drawLine': ctx.moveTo(x, y); ctx.lineTo(z, w); ctx.stroke(); return;
      case 'drawPath':
        if (p.stroke) ctx.stroke(x.path); else ctx.fill(x.path);
        return;
      case 'drawCircle': ctx.arc(x, y, Math.max(0, z), 0, 2 * Math.PI); break;
      default: unsupported('Canvas', name);
    }
    if (!p.stroke) ctx.fill();
    if (p.stroke || p.both) ctx.stroke();
  });
};
