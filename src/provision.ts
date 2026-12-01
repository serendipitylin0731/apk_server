import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import * as path from 'node:path';
import { availableParallelism } from 'node:os';
import { atomicJson, exists, hash, locked, readUrl, transfer } from './io';
import { Archive, host, parseRepository, selectPackages } from './repository';
import { Component, components, componentFile, componentPath, Installed, isFile, scanSdk } from './sdk';
import { extractZip } from './zip';
import { aborted, cancelled, Progress } from './types';

export interface RuntimePaths { sdk: string; adb: string; emulator: string; aapt2: string; image: string; avd: string; avdHome: string; androidHome: string; api: number; abi: string }
export type Consent = (packages: Archive[], total: number) => Promise<boolean>;
export async function defaultRuntimeRoot(storage: string): Promise<string> {
  const directory = path.join(storage, 'runtime');
  if (process.platform === 'win32' && /^c:[\\/]/i.test(directory)) {
    const portable = 'E:\\apk_server';
    const available = await fs.stat(portable).then(stat => stat.isDirectory(), error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return false; }
      throw error;
    });
    if (available) { return path.join(portable, 'runtime'); }
  }
  return directory;
}
interface Inventory { installed: Installed; missing: Component[]; ready?: RuntimePaths; legacyLicense?: string; }
export class Provisioner {
  private readonly workspaces: readonly string[];
  private readonly runtimeRoot: string;
  constructor(roots: string | readonly string[], private readonly consent: Consent, runtimeRoot?: string, private readonly systemSdks: readonly string[] = []) {
    this.workspaces = typeof roots === 'string' ? [roots] : roots;
    this.runtimeRoot = runtimeRoot ?? path.join(this.workspaces[0], '.apk_server', 'runtime');
  }
  private directory(api: number): string { return path.join(this.runtimeRoot, `${process.platform}-${process.arch}-api${api}`); }
  private paths(directory: string, sdk: string, installed: Installed, api: number, abi: string): RuntimePaths {
    return { sdk, adb: path.join(installed['platform-tools']!, componentFile('platform-tools')), emulator: path.join(installed.emulator!, componentFile('emulator')),
      aapt2: path.join(installed['build-tools']!, componentFile('build-tools')), image: installed['system-images']!,
      avd: 'APK_Preview_' + hash(directory).slice(0, 12), avdHome: path.join(directory, 'avd'), androidHome: path.join(directory, 'android-home'), api, abi };
  }
  // Read-only preflight. In particular, never create a lock or a default download
  // directory before the user has had a chance to choose their storage location.
  async inspect(api: number): Promise<Inventory> {
    const { abi } = host(), directory = this.directory(api), managed = path.join(directory, 'sdk');
    const legacy = this.workspaces.map(root => path.join(root, '.apk_server', 'runtime', path.basename(directory), 'sdk'));
    const installed: Installed = {};
    for (const sdk of new Set([managed, ...legacy, this.runtimeRoot, ...this.systemSdks])) {
      let found: Installed;
      try { found = await scanSdk(sdk, api, abi, sdk !== managed && !legacy.includes(sdk)); }
      catch (error) {
        if (sdk !== managed && ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) { continue; }
        throw error;
      }
      for (const kind of components) { installed[kind] ??= found[kind]; }
      if (components.every(kind => found[kind])) {
        if (sdk === managed || !legacy.includes(sdk)) {
          return { installed: found, missing: [], ready: this.paths(directory, sdk, found, api, abi) };
        }
        // Old workspace SDKs are migrated to persistent storage so that deleting
        // or closing the old workspace cannot break other previews.
        return { installed: found, missing: [], legacyLicense: path.join(path.dirname(sdk), 'LICENSES.txt') };
      }
    }
    // A different Android API needs its own image but can reuse host tools.
    const siblings = await fs.readdir(this.runtimeRoot, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') { return []; } throw error;
    });
    for (const entry of siblings) {
      if (!entry.isDirectory() || entry.name === path.basename(directory) ||
          !entry.name.startsWith(`${process.platform}-${process.arch}-api`) || !/api\d+$/.test(entry.name)) { continue; }
      const found = await scanSdk(path.join(this.runtimeRoot, entry.name, 'sdk'), api, abi);
      for (const kind of components) { installed[kind] ??= found[kind]; }
    }
    return { installed, missing: components.filter(kind => !installed[kind]) };
  }
  // A sibling extension host may be copying or installing this exact runtime.
  // Only join an existing writer lock. A fresh install must not create a
  // download directory until the user has chosen one.
  async inspectBeforePrompt(api: number, signal: AbortSignal): Promise<Inventory> {
    aborted(signal);
    const lock = this.directory(api) + '.lock';
    if (await exists(lock)) { return locked(lock, signal, () => this.inspect(api), Infinity); }
    return this.inspect(api);
  }
  async ensure(api: number, progress: Progress, signal?: AbortSignal): Promise<RuntimePaths> {
    const runtime = await this.prepare(api, progress, signal);
    await createAvd(runtime); return runtime;
  }
  async prepare(api: number, progress: Progress, signal?: AbortSignal, allowDownload = true): Promise<RuntimePaths> {
    const abi = host().abi, directory = this.directory(api), sdk = path.join(directory, 'sdk');
    return locked(directory + '.lock', signal, async () => {
      const { installed, missing, ready, legacyLicense } = await this.inspect(api);
      if (ready) {
        progress('正在复用已安装的 Android 运行环境（无需下载）');
        if (ready.sdk === sdk) { await this.record(directory, ready); }
        return ready;
      }
      if (missing.length && !allowDownload) { throw new Error('本地 Android 环境已变化，请重新执行「APK Preview: 准备 Android 运行环境」。'); }
      const packages = missing.length ? await this.archives(api, abi, missing, progress, signal) : [];
      const total = packages.reduce((n, p) => n + p.size, 0);
      if (packages.length) {
        if (!await this.consent(packages, total)) { throw cancelled(); }
        const space = await fs.statfs(this.runtimeRoot), required = Math.max(total * 4, 10 * 1024 ** 3);
        if (space.bavail * space.bsize < required) { throw new Error(`运行环境所在磁盘空间不足，请至少预留 ${Math.ceil(required / 1024 ** 3)} GiB。`); }
      }
      aborted(signal);
      await fs.mkdir(directory, { recursive: true });
      const staging = path.join(directory, '.installing');
      await fs.rm(staging, { recursive: true, force: true }); await fs.mkdir(staging);
      let completed = 0;
      try {
        for (const kind of components) {
          aborted(signal);
          const local = installed[kind], pkg = packages.find(p => p.packagePath.split(';')[0] === kind);
          const build = kind === 'build-tools' ? (local ? path.basename(local) : pkg!.packagePath.split(';')[1]) : undefined;
          const destination = path.join(sdk, componentPath(kind, api, abi, build));
          if (local === destination) { continue; }
          let prepared: string;
          if (local) {
            progress(`正在复制已有的 ${kind}（无需联网）`);
            prepared = path.join(staging, kind);
            await fs.cp(local, prepared, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE,
              filter: () => { aborted(signal); return true; } });
          } else {
            if (!pkg) { throw new Error(`无法准备 ${kind}。`); }
            const zip = path.join(staging, kind + '.zip'), unpacked = path.join(staging, kind);
            await transfer({ uri: pkg.url }, zip, value => progress(`下载运行环境：${pkg.name}`, { received: completed + value.received, total }), signal, pkg.checksum, pkg.size);
            completed += pkg.size;
            progress(`正在解压：${pkg.name}`, { received: completed, total });
            await extractZip(zip, unpacked, signal); await fs.rm(zip);
            prepared = await this.findRoot(unpacked, componentFile(kind));
          }
          aborted(signal);
          if (!await isFile(path.join(prepared, componentFile(kind)))) { throw new Error(`运行环境组件不完整：${kind}。`); }
          await fs.mkdir(path.dirname(destination), { recursive: true });
          // Only replace the managed component after its replacement is ready.
          // Keep the AVD and other completed packages, including on cancellation.
          await fs.rm(destination, { recursive: true, force: true }); await fs.rename(prepared, destination);
          installed[kind] = destination;
        }
        if (legacyLicense && await isFile(legacyLicense)) { await fs.copyFile(legacyLicense, path.join(directory, 'LICENSES.txt')); }
        if (packages.length) { await fs.appendFile(path.join(directory, 'LICENSES.txt'), packages.map(p => p.name + '\n' + p.license).join('\n\n') + '\n'); }
        const runtime = this.paths(directory, sdk, installed, api, abi);
        await this.record(directory, runtime); progress('Android 运行环境已就绪'); return runtime;
      } finally { await fs.rm(staging, { recursive: true, force: true }); }
    }, Infinity);
  }
  private async record(directory: string, paths: RuntimePaths): Promise<void> {
    const marker = path.join(directory, 'ready.json');
    const old = await fs.readFile(marker, 'utf8').catch(error => { if (error.code !== 'ENOENT') { throw error; } });
    if (old !== JSON.stringify(paths, null, 2)) { await atomicJson(marker, paths); }
  }
  private async archives(api: number, abi: string, missing: Component[], progress: Progress, signal?: AbortSignal): Promise<Archive[]> {
    progress('正在读取 Android 官方运行环境信息');
    const repo = 'https://dl.google.com/android/repository/repository2-3.xml';
    const images = 'https://dl.google.com/android/repository/sys-img/google_apis/sys-img2-3.xml';
    const fetch = async (url: string) => parseRepository(await readUrl(url, signal), url);
    const [tools, systems] = await Promise.all([missing.some(k => k !== 'system-images') ? fetch(repo) : [], missing.includes('system-images') ? fetch(images) : []]);
    return selectPackages(tools, systems, api, abi, missing);
  }
  private async findRoot(directory: string, file: string, depth = 0): Promise<string> {
    if (await isFile(path.join(directory, file))) { return directory; }
    if (depth < 3) {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) { try { return await this.findRoot(path.join(directory, entry.name), file, depth + 1); } catch { /* try another archive directory */ } }
      }
    }
    throw new Error(`官方压缩包缺少 ${file}，请重试。`);
  }
}
export async function createAvd(runtime: RuntimePaths): Promise<void> {
  const avd = path.join(runtime.avdHome, `${runtime.avd}.avd`);
  await fs.mkdir(avd, { recursive: true }); await fs.mkdir(runtime.androidHome, { recursive: true });
  // The emulator can expand its initial data partition (e.g. 4 -> 6 GiB).
  // Reverting that size makes the saved hardware configuration incompatible.
  const previous = await Promise.all(['config.ini', 'hardware-qemu.ini', path.join('snapshots', 'default_boot', 'hardware.ini')]
    .map(file => fs.readFile(path.join(avd, file), 'utf8').catch(() => '')));
  let partition = '4G', partitionBytes = 4 * 1024 ** 3;
  for (const ini of previous) {
    const size = /^disk\.dataPartition\.size\s*=\s*(\d+)([kmg]?)\s*$/im.exec(ini);
    if (!size) { continue; }
    const power = size[2] ? 'kmg'.indexOf(size[2].toLowerCase()) + 1 : 0;
    const bytes = Number(size[1]) * 1024 ** power;
    if (Number.isSafeInteger(bytes) && bytes > partitionBytes) { partition = size[1] + size[2]; partitionBytes = bytes; }
  }
  await fs.writeFile(path.join(runtime.avdHome, `${runtime.avd}.ini`), `avd.ini.encoding=UTF-8\npath=${avd}\ntarget=android-${runtime.api}\n`);
  // Preserve the CPU topology expected by existing Quick Boot snapshots.
  const savedCores = previous.map(ini => /^hw\.cpu\.ncore\s*=\s*([1-9]\d*)\s*$/m.exec(ini)?.[1]).find(Boolean);
  const cores = process.platform === 'linux' && !runtime.avd.endsWith('_software_v1')
    ? savedCores || String(Math.min(4, availableParallelism())) : '2';
  const config = {
    'avd.ini.encoding': 'UTF-8', 'AvdId': runtime.avd, 'avd.ini.displayname': 'APK Preview',
    'image.sysdir.1': runtime.image + path.sep, 'abi.type': runtime.abi, 'hw.cpu.arch': runtime.abi === 'arm64-v8a' ? 'arm64' : 'x86_64',
    'hw.cpu.ncore': cores, 'hw.ramSize': '2048', 'vm.heapSize': '256', 'hw.lcd.width': '720', 'hw.lcd.height': '1280', 'hw.lcd.density': '320',
    'hw.gpu.enabled': 'yes', 'hw.gpu.mode': 'swiftshader', 'hw.keyboard': 'yes', 'hw.mainKeys': 'no',
    'disk.dataPartition.size': partition, 'showDeviceFrame': 'no', 'fastboot.forceColdBoot': process.platform === 'linux' ? 'no' : 'yes', 'tag.id': 'google_apis', 'tag.display': 'Google APIs'
  };
  await fs.writeFile(path.join(avd, 'config.ini'), Object.entries(config).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
}
