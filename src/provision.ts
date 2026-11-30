import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import * as path from 'node:path';
import { atomicJson, hash, locked, readUrl, transfer } from './io';
import { Archive, host, parseRepository, selectPackages } from './repository';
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
export class Provisioner {
  private readonly runtimeRoot: string;
  constructor(private readonly root: string, private readonly consent: Consent, runtimeRoot?: string) {
    this.runtimeRoot = runtimeRoot ?? path.join(root, '.apk_server', 'runtime');
  }
  async ensure(api: number, progress: Progress, signal?: AbortSignal): Promise<RuntimePaths> {
    const target = host();
    const name = `${process.platform}-${process.arch}-api${api}`;
    const directory = path.join(this.runtimeRoot, name);
    return locked(`${directory}.lock`, signal, async () => {
      const marker = path.join(directory, 'ready.json');
      const cached = await this.cached(directory, api, target.abi);
      if (cached) {
        progress('正在复用已安装的 Android 运行环境（无需下载）');
        await this.createAvd(cached); return cached;
      }
      const legacy = path.join(this.root, '.apk_server', 'runtime', name);
      if (path.resolve(legacy) !== path.resolve(directory)) {
        const previous = await this.cached(legacy, api, target.abi);
        if (previous) { return this.migrate(previous, directory, progress, signal); }
      }
      progress('正在读取 Android 官方运行环境信息');
      const repoUrl = 'https://dl.google.com/android/repository/repository2-3.xml';
      const imageUrl = 'https://dl.google.com/android/repository/sys-img/google_apis/sys-img2-3.xml';
      const [repository, images] = await Promise.all([readUrl(repoUrl, signal), readUrl(imageUrl, signal)]);
      const packages = selectPackages(parseRepository(repository, repoUrl), parseRepository(images, imageUrl), api, target.abi);
      const total = packages.reduce((n, p) => n + p.size, 0);
      if (!await this.consent(packages, total)) { throw cancelled(); }
      aborted(signal);
      const space = await fs.statfs(this.runtimeRoot);
      const required = Math.max(total * 4, 10 * 1024 ** 3);
      if (space.bavail * space.bsize < required) { throw new Error(`运行环境所在磁盘空间不足，请至少预留 ${Math.ceil(required / 1024 ** 3)} GiB。`); }
      const staging = `${directory}.installing`;
      await fs.rm(staging, { recursive: true, force: true });
      await fs.mkdir(staging, { recursive: true });
      let completed = 0;
      try {
        const buildVersion = packages[2].packagePath.split(';')[1];
        for (const [index, pkg] of packages.entries()) {
          aborted(signal);
          const zip = path.join(staging, `package-${index}.zip`);
          await transfer({ uri: pkg.url }, zip, value => progress(`下载运行环境：${pkg.name}`, { received: completed + value.received, total }), signal, pkg.checksum, pkg.size);
          progress(`正在解压：${pkg.name}`, { received: completed + pkg.size, total });
          const unpacked = path.join(staging, `unpacked-${index}`);
          await extractZip(zip, unpacked, signal);
          const executable = index === 0 ? this.exe('adb') : index === 1 ? this.exe('emulator') : index === 2 ? this.exe('aapt2') : 'system.img';
          const packageRoot = await this.findRoot(unpacked, executable);
          const relative = index === 0 ? 'platform-tools' : index === 1 ? 'emulator' : index === 2 ? `build-tools/${buildVersion}` : `system-images/android-${api}/google_apis/${target.abi}`;
          const destination = path.join(staging, 'sdk', relative);
          await fs.mkdir(path.dirname(destination), { recursive: true });
          await fs.rename(packageRoot, destination);
          await fs.rm(unpacked, { recursive: true, force: true }); await fs.rm(zip);
          completed += pkg.size;
        }
        aborted(signal);
        await fs.rm(directory, { recursive: true, force: true });
        await fs.rename(staging, directory);
        const paths = this.paths(directory, api, target.abi, buildVersion);
        await fs.writeFile(path.join(directory, 'LICENSES.txt'), packages.map(p => `${p.name}\n${p.license}`).join('\n\n'));
        await atomicJson(marker, paths);
        await this.createAvd(paths);
        progress('Android 运行环境已就绪'); return paths;
      } finally { await fs.rm(staging, { recursive: true, force: true }); }
    });
  }
  private async cached(directory: string, api: number, abi: string): Promise<RuntimePaths | undefined> {
    const marker = path.join(directory, 'ready.json');
    let saved: RuntimePaths | undefined;
    try { saved = JSON.parse(await fs.readFile(marker, 'utf8')) as RuntimePaths; }
    catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; }
    }
    // Recompute paths so moved or copied runtimes never execute old absolute paths.
    if (saved && typeof saved.aapt2 === 'string') {
      const paths = this.paths(directory, api, abi, path.basename(path.dirname(saved.aapt2)));
      return await this.complete(paths) ? paths : undefined;
    }
    // A lost completion record does not mean the already installed SDK is lost.
    let builds: string[];
    try { builds = (await fs.readdir(path.join(directory, 'sdk', 'build-tools'), { withFileTypes: true })).filter(entry => entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name)).map(entry => entry.name); }
    catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) { return undefined; }
      throw error;
    }
    builds.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    for (const build of builds) {
      const paths = this.paths(directory, api, abi, build);
      if (await this.complete(paths)) { await atomicJson(marker, paths); return paths; }
    }
    return undefined;
  }
  private async complete(paths: RuntimePaths): Promise<boolean> {
    return (await Promise.all([paths.adb, paths.emulator, paths.aapt2, path.join(paths.image, 'system.img')].map(file => this.isFile(file)))).every(Boolean);
  }
  private async migrate(previous: RuntimePaths, directory: string, progress: Progress, signal?: AbortSignal): Promise<RuntimePaths> {
    progress('正在将已下载的 Android 环境复制到共享目录（无需联网）');
    const staging = `${directory}.installing`;
    await fs.rm(staging, { recursive: true, force: true }); await fs.mkdir(staging, { recursive: true });
    try {
      // Keep the old SDK usable by older plugin versions and active sessions.
      // Device data is not copied while it may be in use by another preview.
      await fs.cp(previous.sdk, path.join(staging, 'sdk'), {
        recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE,
        filter: () => { aborted(signal); return true; }
      });
      await fs.copyFile(path.join(path.dirname(previous.sdk), 'LICENSES.txt'), path.join(staging, 'LICENSES.txt'))
        .catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } });
      aborted(signal);
      const build = path.basename(path.dirname(previous.aapt2));
      const staged = this.paths(staging, previous.api, previous.abi, build);
      if (!await this.complete(staged)) { throw new Error('已有运行环境复制不完整，请重试；原文件已保留。'); }
      await fs.rm(directory, { recursive: true, force: true }); await fs.rename(staging, directory);
      const paths = this.paths(directory, previous.api, previous.abi, build);
      await atomicJson(path.join(directory, 'ready.json'), paths);
      await this.createAvd(paths); progress('共享 Android 运行环境已就绪'); return paths;
    } finally { await fs.rm(staging, { recursive: true, force: true }); }
  }
  private exe(name: string): string { return process.platform === 'win32' ? `${name}.exe` : name; }
  private paths(directory: string, api: number, abi: string, build: string): RuntimePaths {
    const sdk = path.join(directory, 'sdk');
    return { sdk, adb: path.join(sdk, 'platform-tools', this.exe('adb')), emulator: path.join(sdk, 'emulator', this.exe('emulator')),
      aapt2: path.join(sdk, 'build-tools', build, this.exe('aapt2')), image: path.join(sdk, 'system-images', `android-${api}`, 'google_apis', abi),
      avd: 'APK_Preview_' + hash(directory).slice(0, 12), avdHome: path.join(directory, 'avd'), androidHome: path.join(directory, 'android-home'), api, abi };
  }
  private async findRoot(directory: string, file: string, depth = 0): Promise<string> {
    if (await this.isFile(path.join(directory, file))) { return directory; }
    if (depth < 3) {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) { try { return await this.findRoot(path.join(directory, entry.name), file, depth + 1); } catch { /* another archive directory */ } }
      }
    }
    throw new Error(`官方压缩包缺少 ${file}，请重试。`);
  }
  private async isFile(file: string): Promise<boolean> {
    return fs.stat(file).then(stat => stat.isFile(), error => {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) { return false; }
      throw error;
    });
  }
  private async createAvd(runtime: RuntimePaths): Promise<void> {
    await createAvd(runtime);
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
  const config = {
    'avd.ini.encoding': 'UTF-8', 'AvdId': runtime.avd, 'avd.ini.displayname': 'APK Preview',
    'image.sysdir.1': runtime.image + path.sep, 'abi.type': runtime.abi, 'hw.cpu.arch': runtime.abi === 'arm64-v8a' ? 'arm64' : 'x86_64',
    'hw.cpu.ncore': '2', 'hw.ramSize': '2048', 'vm.heapSize': '256', 'hw.lcd.width': '720', 'hw.lcd.height': '1280', 'hw.lcd.density': '320',
    'hw.gpu.enabled': 'yes', 'hw.gpu.mode': 'swiftshader', 'hw.keyboard': 'yes', 'hw.mainKeys': 'no',
    'disk.dataPartition.size': partition, 'showDeviceFrame': 'no', 'fastboot.forceColdBoot': process.platform === 'linux' ? 'no' : 'yes', 'tag.id': 'google_apis', 'tag.display': 'Google APIs'
  };
  await fs.writeFile(path.join(avd, 'config.ini'), Object.entries(config).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
}
