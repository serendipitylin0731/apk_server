import { spawn, SpawnOptions } from 'node:child_process';
import { aborted } from './types';

export async function run(file: string, args: string[], options: { signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv; maxBytes?: number } = {}): Promise<Buffer> {
  aborted(options.signal);
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, shell: false, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] } satisfies SpawnOptions);
    const chunks: Buffer[] = []; const errors: Buffer[] = []; let bytes = 0; let failure: Error | undefined;
    const timer = setTimeout(() => { failure = new Error(`${file.split(/[\\/]/).pop()} 执行超时。`); child.kill(); }, options.timeout ?? 30_000);
    const onAbort = () => { failure = options.signal?.reason; child.kill(); };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const collect = (target: Buffer[], chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > (options.maxBytes ?? 24 * 1024 * 1024)) { failure = new Error('Android 命令输出超过大小限制。'); child.kill(); }
      else { target.push(chunk); }
    };
    child.stdout?.on('data', chunk => collect(chunks, chunk)); child.stderr?.on('data', chunk => collect(errors, chunk));
    const cleanup = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort); };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('close', code => {
      cleanup();
      if (failure) { reject(failure); }
      else if (code !== 0) { reject(new Error(Buffer.concat([...errors, ...chunks]).toString('utf8').trim() || `Android 命令退出：${code}`)); }
      else { resolve(Buffer.concat(chunks)); }
    });
    if (options.signal?.aborted) { onAbort(); }
  });
}
