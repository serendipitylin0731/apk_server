import { parse, type Identifier, type Literal, type Node, type Pattern, type ImportExpression } from 'acorn';

type Resolve = (base: string, reference: string) => string | undefined;
const key = (node: Identifier | Literal) => node.type === 'Identifier' ? node.name : String(node.value);
const quote = (value: string) => JSON.stringify(value);
function bindings(pattern: Pattern): string[] {
  switch (pattern.type) {
    case 'Identifier': return [pattern.name];
    case 'AssignmentPattern': return bindings(pattern.left);
    case 'ArrayPattern': return pattern.elements.flatMap(item => item ? bindings(item) : []);
    case 'RestElement': return bindings(pattern.argument);
    case 'ObjectPattern': return pattern.properties.flatMap(p => bindings(p.type === 'RestElement' ? p : p.value));
    default: return [];
  }
}

// Statically link literal imports to files from this APK. Never resolve a
// dependency on disk or over HTTP, and never evaluate guest code in Node.
// The generated module runs under the same opaque frame and nonce as the
// original page. The linker introduces no eval, blob or data script sources.
export function linkModules(entry: string, source: string, files: ReadonlyMap<string, Buffer>,
  resolve: Resolve, spend: (amount: number) => void): string {
  if (!/\b(?:import|export)\b/.test(source)) return source;
  const units: string[] = [], indices = new Map<string, number>();
  let bytes = 0, nodes = 0, helpers = 0;
  const unsupported = (why: string): never => { throw new Error('网页模块无法加载，' + why + '。'); };
  function visit(file: string, code: string, depth: number): number {
    const previous = indices.get(file);
    if (previous !== undefined) return previous;
    if (depth > 24 || units.length >= 64 || (bytes += Buffer.byteLength(code)) > 1536 * 1024) {
      return unsupported('依赖层数、数量或大小超过轻量预览上限');
    }
    const index = units.length;
    indices.set(file, index); units.push('');
    if (file.endsWith('.json')) {
      units[index] = 'async (out)=>{out.default=JSON.parse(' + quote(code) + ')}';
      return index;
    }
    let tree;
    try { tree = parse(code, { ecmaVersion: 'latest', sourceType: 'module' }); }
    catch { return unsupported('无法解析 ' + file.slice(0, 120)); }
    const edits: { start: number; end: number; text: string }[] = [];
    const imports: string[] = [], exports: string[] = [];
    let prefix = '$apk' + index + '_';
    while (code.includes(prefix)) {
      if (prefix.length > 64) return unsupported('模块内部名称冲突');
      prefix += '_';
    }
    const out = prefix + 'out', load = prefix + 'load';
    const dependency = (input: unknown) => {
      if (typeof input !== 'string') return unsupported('需要固定的包内路径');
      const name = resolve(file, input);
      if (!name || !/\.(?:m?js|json)$/i.test(name) || !files.has(name)) return unsupported('未找到包内依赖 ' + input.slice(0, 120));
      if (indices.has(name)) return indices.get(name)!;
      const body = files.get(name)!;
      spend(body.length);
      return visit(name, body.toString('utf8'), depth + 1);
    };
    const ref = (input: Literal) => {
      const name = prefix + 'dep' + imports.length;
      imports.push(`const ${name}=await ${load}(${dependency(input.value)});`);
      return name;
    };
    const expose = (name: string, value: string) => {
      if (++helpers > 4096) return unsupported('导出过多');
      exports.push(`Object.defineProperty(${out},${quote(name)},{enumerable:true,get:()=>${value}});`);
    };
    for (const node of tree.body) {
      const { start, end } = node;
      switch (node.type) {
        case 'ImportDeclaration': {
          const dep = ref(node.source);
          for (const s of node.specifiers) {
            const suffix = s.type === 'ImportNamespaceSpecifier' ? '' :
              '[' + quote(s.type === 'ImportDefaultSpecifier' ? 'default' : key(s.imported)) + ']';
            imports.push(`const ${s.local.name}=${dep}${suffix};`);
          }
          edits.push({ start, end, text: '' });
          break;
        }
        case 'ExportDefaultDeclaration': {
          const d = node.declaration;
          const named = (d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id;
          const variable = named ? named.name : prefix + 'default';
          edits.push({ start, end: d.start, text: named ? '' : 'const ' + variable + '=' });
          if (!named) edits.push({ start: end, end, text: ';' });
          expose('default', variable);
          break;
        }
        case 'ExportNamedDeclaration': {
          const d = node.declaration;
          if (d) {
            edits.push({ start, end: d.start, text: '' });
            const names = d.type === 'VariableDeclaration' ? d.declarations.flatMap(v => bindings(v.id)) : d.id ? [d.id.name] : [];
            for (const name of names) expose(name, name);
          } else {
            const dep = node.source && ref(node.source);
            for (const s of node.specifiers) expose(key(s.exported), dep ? dep + '[' + quote(key(s.local)) + ']' : key(s.local));
            edits.push({ start, end, text: '' });
          }
          break;
        }
        case 'ExportAllDeclaration': {
          const dep = ref(node.source);
          if (node.exported) expose(key(node.exported), dep);
          else exports.push(`for (const k of Object.keys(${dep})) if(k!=='default' && !(k in ${out})) Object.defineProperty(${out},k,{enumerable:true,get:()=>${dep}[k]});`);
          edits.push({ start, end, text: '' });
        }
      }
    }
    // Walk literal dynamic imports too. A variable or remote URL cannot be
    // forwarded to the browser's module loader from an opaque document.
    const stack: Node[] = [tree];
    while (stack.length) {
      if (++nodes > 90000) return unsupported('语法树超出预览上限');
      const node = stack.pop()!;
      if (node.type === 'ImportExpression') {
        const spec = (node as ImportExpression).source;
        if (spec.type !== 'Literal') return unsupported('动态导入路径需要字符串常量');
        edits.push({ start: node.start, end: node.end, text: load + '(' + dependency(spec.value) + ')' });
        continue;
      }
      if (node.type === 'MetaProperty' && code.slice(node.start, node.end) === 'import.meta') {
        edits.push({ start: node.start, end: node.end, text: '({url:' + quote('https://apk.invalid/' + file) + '})' });
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) { for (const el of child) if (el?.type) stack.push(el); }
        else if (child && typeof child === 'object' && 'type' in child) stack.push(child as Node);
      }
    }
    const body: string[] = [];
    let at = 0;
    for (const edit of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
      if (at > edit.start) return unsupported('导入表达式无法展开');
      body.push(code.slice(at, edit.start), edit.text); at = edit.end;
    }
    body.push(code.slice(at));
    units[index] = `async (${out},${load})=>{\n${imports.join('\n')}\n${body.join('')}\n;${exports.join('\n')}\n}`;
    return index;
  }
  visit(entry, source, 0);
  return `const units=[${units.join(',\n')}],cache=new Map();
async function load(i){
  if(cache.has(i))return cache.get(i);
  const result=Object.create(null);
  cache.set(i,result);
  await units[i](result,load);
  return result;
}
await load(0);`;
}
