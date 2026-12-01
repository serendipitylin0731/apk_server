import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { locked } from './io';
import { aborted } from './types';

export const linuxGuardSha256 = '5eebe7b09a9f12f37b68054808c5c6ab5f9f26fd8e3414f17e4479bdf9445369';
const filename = 'libapk-preview-nodump.so';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export async function prepareLinuxGuard(emulator: string, env: NodeJS.ProcessEnv, signal?: AbortSignal,
  source = path.resolve(__dirname, '..', 'native', 'linux-x64', filename), stateDirectory?: string): Promise<NodeJS.ProcessEnv> {
  aborted(signal);
  const directory = path.join(stateDirectory ?? path.dirname(emulator), 'lib64'), target = path.join(directory, filename);
  await fs.mkdir(directory, { recursive: true });
  await locked(`${target}.lock`, signal, async () => {
    try { if (digest(await fs.readFile(target)) === linuxGuardSha256) { return; } } catch { /* prepare owned runtime copy */ }
    const bytes = await fs.readFile(source);
    if (digest(bytes) !== linuxGuardSha256) { throw new Error('Linux 运行保护文件校验失败，请重新安装插件。'); }
    const temporary = `${target}.part`;
    try { aborted(signal); await fs.writeFile(temporary, bytes, { mode: 0o755 }); aborted(signal); await fs.rename(temporary, target); }
    finally { await fs.rm(temporary, { force: true }); }
  });
  // LD_PRELOAD splits on whitespace; use a basename and LD_LIBRARY_PATH so
  // workspaces containing spaces remain supported. SDK launchers preserve it.
  return { ...env, LD_PRELOAD: [filename, env.LD_PRELOAD].filter(Boolean).join(' '),
    LD_LIBRARY_PATH: [directory, env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter) };
}
