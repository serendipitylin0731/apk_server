import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const components = ['platform-tools', 'emulator', 'build-tools', 'system-images'] as const;
export type Component = typeof components[number];
export type Installed = Partial<Record<Component, string>>;
export const componentNames: Record<Component, string> = {
  'platform-tools': 'ADB', emulator: 'Android Emulator', 'build-tools': 'Build Tools（aapt2）', 'system-images': 'Google APIs 系统镜像'
};
export function componentFile(kind: Component): string {
  if (kind === 'system-images') { return 'system.img'; }
  const name = kind === 'platform-tools' ? 'adb' : kind === 'build-tools' ? 'aapt2' : 'emulator';
  return process.platform === 'win32' ? name + '.exe' : name;
}
export function componentPath(kind: Component, api: number, abi: string, build?: string): string {
  if (kind === 'system-images') { return path.join(kind, 'android-' + api, 'google_apis', abi); }
  if (kind === 'build-tools') { return path.join(kind, build!); }
  return kind;
}
function absent(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
}
export async function isFile(file: string): Promise<boolean> {
  return fs.stat(file).then(stat => stat.isFile(), error => { if (absent(error)) { return false; } throw error; });
}
export async function scanSdk(sdk: string, api: number, abi: string, external = false): Promise<Installed> {
  const installed: Installed = {};
  await Promise.all(components.map(async kind => {
    let directories: string[];
    if (kind === 'build-tools') {
      const builds = path.join(sdk, kind);
      const entries = await fs.readdir(builds).catch(error => { if (absent(error)) { return []; } throw error; });
      directories = entries.filter(name => /^\d+\.\d+\.\d+$/.test(name))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).map(name => path.join(builds, name));
    } else { directories = [path.join(sdk, componentPath(kind, api, abi))]; }
    for (const dir of directories) {
      const file = path.join(dir, componentFile(kind));
      if (!await isFile(file)) { continue; }
      if (external && kind !== 'system-images' && process.platform !== 'win32') {
        const executable = await fs.access(file, constants.X_OK).then(() => true, () => false);
        if (!executable) { continue; }
      }
      installed[kind] = dir; break;
    }
  }));
  return installed;
}
export function systemSdkRoots(env = process.env, home = os.homedir()): string[] {
  const values = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT];
  if (process.platform === 'win32') { values.push(path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Android', 'Sdk')); }
  else if (process.platform === 'darwin') { values.push(path.join(home, 'Library', 'Android', 'sdk')); }
  else { values.push(path.join(home, 'Android', 'Sdk'), '/usr/lib/android-sdk', '/opt/android-sdk'); }
  for (const entry of (env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(entry)) { continue; }
    const dir = path.resolve(entry);
    if (['platform-tools', 'emulator'].includes(path.basename(dir).toLowerCase())) { values.push(path.dirname(dir)); }
    if (path.basename(path.dirname(dir)).toLowerCase() === 'build-tools') { values.push(path.dirname(path.dirname(dir))); }
  }
  return [...new Set(values.filter((v): v is string => !!v && path.isAbsolute(v)).map(v => path.resolve(v)))];
}
