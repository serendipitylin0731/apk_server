import { parse } from 'acorn';

// Decode only literal arguments of React's JSX runtime. Never call a Metro
// factory, resolve imports, run the bundle, or evaluate a user expression.
export interface ElementData { type: string; props: Record<string, unknown>; children: ElementData[]; text: string }
interface Expr {
  type: string; name?: string; value?: unknown; object?: Expr; property?: Expr; callee?: Expr; arguments?: Expr[];
  key?: Expr; id?: Expr; init?: Expr; expressions?: Expr[]; properties?: Expr[]; elements?: Expr[];
}
const components = new Set(['Text', 'View', 'ScrollView', 'SafeAreaView', 'TextInput', 'Button', 'Switch',
  'Pressable', 'TouchableOpacity', 'Image', 'ActivityIndicator', 'KeyboardAvoidingView', 'StatusBar', 'Fragment']);
function symbol(expr: Expr | undefined): string {
  if (!expr) return '';
  if (expr.type === 'SequenceExpression') expr = expr.expressions?.at(-1) ?? expr;
  return expr.property?.name ?? expr.name ?? '';
}
function entries(node?: Expr) {
  const map = new Map<string, Expr>();
  if (node?.type === 'ObjectExpression') {
    for (const p of node.properties ?? []) {
      const key = p.key?.name ?? p.key?.value;
      if (typeof key === 'string' && p.value && typeof p.value === 'object') map.set(key, p.value as Expr);
    }
  }
  return map;
}
function findElements(input: string): ElementData[] {
  const tree = parse(input, { ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true }) as unknown as Expr;
  const pending = [tree], calls: Expr[] = [], nested = new Set<Expr>();
  const styles = new Map<string, Expr>();
  let budget = 32000;
  while (pending.length) {
    if (--budget <= 0) return [];
    const n = pending.pop()!;
    if (n.type === 'CallExpression' && ['createElement', 'jsx', 'jsxs', 'jsxDEV'].includes(symbol(n.callee))) {
      calls.push(n);
    } else if (n.type === 'VariableDeclarator' && n.id?.name && symbol(n.init?.callee) === 'create') {
      for (const [key, v] of entries(n.init?.arguments?.[0])) styles.set(n.id.name + '.' + key, v);
    }
    for (const item of Object.values(n)) {
      if (Array.isArray(item)) {
        for (const el of item) if (el?.type) pending.push(el);
      } else if (item?.type) pending.push(item);
    }
  }
  if (calls.length > 700) return [];
  function direct(n: Expr) {
    const props = entries(n.arguments?.[1]), children = props.get('children');
    return children ? children.type === 'ArrayExpression' ? children.elements ?? [] : [children] : n.arguments?.slice(2) ?? [];
  }
  for (const n of calls) for (const el of direct(n)) if (el) nested.add(el);
  function literal(n?: Expr): string {
    if (n?.type !== 'Literal' || !['number', 'string', 'boolean'].includes(typeof n.value)) return '';
    return String(n.value).slice(0, 2048);
  }
  function build(n: Expr, depth: number): ElementData | undefined {
    if (!n || depth > 30 || --budget < 0) return;
    const type = symbol(n.arguments?.[0]);
    if (!components.has(type) || type === 'StatusBar') return;
    const props = entries(n.arguments?.[1]), result: ElementData = { type, props: Object.create(null), children: [], text: '' };
    for (const key of ['value', 'title', 'placeholder', 'accessibilityLabel', 'disabled', 'horizontal']) {
      const val = literal(props.get(key));
      if (val) result.props[key] = val;
    }
    const style = props.get('style');
    for (const item of style?.elements ?? [style]) {
      const source = item?.type === 'MemberExpression' ? styles.get(symbol(item.object) + '.' + symbol(item)) : item;
      for (const [key, val] of entries(source)) result.props[key] = literal(val);
    }
    for (const child of direct(n)) {
      if (!child) continue;
      const item = build(child, depth + 1);
      if (item) result.children.push(item);
      else if (result.text.length < 2048) result.text += literal(child);
    }
    return result;
  }
  return calls.reverse().filter(n => !nested.has(n)).map(n => build(n, 0)).filter((n): n is ElementData => !!n);
}

export function reactTrees(source: string): ElementData[] {
  const result: ElementData[] = [];
  let remaining = 640 * 1024, start = 0, count = 0;
  // Metro writes a sequence of __d factory calls. Bound each parse and skip
  // library modules without native view constructors.
  while (start < source.length && result.length < 32 && count++ < 5000) {
    const next = source.indexOf('__d(', start + 1);
    const end = next < 0 ? source.length : next;
    const chunk = source.slice(start, end);
    start = end;
    if (chunk.length > 160 * 1024 || chunk.length > remaining ||
        !/\b(?:jsxDEV|jsx|jsxs|createElement)\b/.test(chunk) ||
        !/\b(?:Text|View|SafeAreaView|TextInput|Button|Pressable|ScrollView)\b/.test(chunk)) continue;
    remaining -= chunk.length;
    try { result.push(...findElements(chunk).slice(0, 32 - result.length)); }
    catch { /* A malformed or unsupported module cannot block another screen. */ }
  }
  return result;
}
