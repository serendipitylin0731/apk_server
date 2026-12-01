import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { locked, transfer } from './io';
import { RuntimePaths } from './provision';
import { aborted, Progress } from './types';
import { extractZip } from './zip';

export interface TcgBuild {
  version: string;
  url: string;
  size: number;
  archiveSha256: string;
  originalSha256: string;
  patchedSha256: string;
  patches: { offset: number; before: number; after: number }[];
}
// Google Emulator archive, 37.3.10 stable, build 16970787. Both the downloaded
// archive and the executable before/after repair are pinned independently.
export const windowsTcgBuild: TcgBuild = {
  version: '37.3.10',
  url: 'https://dl.google.com/android/repository/emulator-windows_x64-16970787.zip',
  size: 456613348,
  archiveSha256: 'd069eab462ea1da4a18e21b0887c4f95ea240ffba26a1760db056a6f1b0c0338',
  originalSha256: '4e656d41b74247fee04a0acbfc6f7d562c46407063257d84fb92edcb87f4c5b5',
  patchedSha256: '406f8d4605f83142b9cd6b4134b8f75b5e4f6b57b2c8910901678344d6045f6f',
  patches: [
    { offset: 5703269, before: 0x41, after: 0x69 }, { offset: 5703273, before: 0x49, after: 0x71 },
    { offset: 5703345, before: 0x41, after: 0x69 }, { offset: 5703349, before: 0x49, after: 0x71 }
  ]
};
const qemuRelative = path.join('qemu', 'windows-x86_64', 'qemu-system-x86_64-headless.exe');
const repairedName = 'qemu-system-x86_64-headless-apk-preview.exe';
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

// sigsetjmp_impl / siglongjmp_impl omit R13/R14. TCG uses those registers;
// losing R14 makes cpu_exec reload current_cpu from an unrelated TLS address.
// Use two existing slots for nonvolatile R13/R14 instead of volatile R8/R9.
// See docs/windows-software-runtime.md for the upstream source and ABI analysis.
export function repairWindowsJumpRegisters(image: Buffer, build: Pick<TcgBuild, 'originalSha256' | 'patchedSha256' | 'patches'> = windowsTcgBuild): Buffer {
  if (digest(image) !== build.originalSha256) { throw new Error('Windows 软件执行器版本或校验值不匹配，未修改文件。'); }
  const repaired = Buffer.from(image), seen = new Set<number>();
  if (build.patches.length !== 4) { throw new Error('Windows 软件执行器修复配置无效。'); }
  for (const patch of build.patches) {
    if (!Number.isInteger(patch.offset) || patch.offset < 0 || patch.offset >= image.length || seen.has(patch.offset)
      || !Number.isInteger(patch.before) || !Number.isInteger(patch.after) || patch.before < 0 || patch.before > 255
      || patch.after < 0 || patch.after > 255 || image[patch.offset] !== patch.before) { throw new Error('Windows 软件执行器原始字节不匹配。'); }
    seen.add(patch.offset); repaired[patch.offset] = patch.after;
  }
  if (digest(repaired) !== build.patchedSha256) { throw new Error('Windows 软件执行器修复校验失败。'); }
  return repaired;
}

export class WindowsSoftwareRuntime {
  constructor(private readonly runtime: Pick<RuntimePaths, 'sdk' | 'emulator'>, private readonly build = windowsTcgBuild) {}
  async ensure(progress: Progress, signal?: AbortSignal): Promise<string> {
    aborted(signal);
    let emulatorRoot = path.dirname(this.runtime.emulator);
    if (!await this.matches(path.join(emulatorRoot, qemuRelative), this.build.originalSha256)) {
      emulatorRoot = await this.downloadValidatedBuild(progress, signal);
    }
    const source = path.join(emulatorRoot, qemuRelative);
    const target = path.join(path.dirname(source), repairedName);
    return locked(`${target}.lock`, signal, async () => {
      if (await this.matches(target, this.build.patchedSha256)) { return target; }
      aborted(signal);
      progress('正在准备 Windows 软件运行环境');
      const original = await fs.readFile(source);
      if (digest(original) !== this.build.originalSha256) { throw new Error('Windows 软件执行器原文件校验失败，未修改文件。'); }
      const repaired = repairWindowsJumpRegisters(original, this.build);
      if (digest(repaired) !== this.build.patchedSha256) { throw new Error('Windows 软件执行器修复校验失败。'); }
      const temporary = `${target}.part`;
      try {
        aborted(signal);
        await fs.writeFile(temporary, repaired, { mode: 0o755 });
        aborted(signal);
        await fs.rename(temporary, target);
      } finally { await fs.rm(temporary, { force: true }); }
      // The original official SDK executable remains byte-for-byte untouched.
      return target;
    });
  }
  private async matches(file: string, expected: string): Promise<boolean> {
    try { return digest(await fs.readFile(file)) === expected; } catch { return false; }
  }
  private async downloadValidatedBuild(progress: Progress, signal?: AbortSignal): Promise<string> {
    // A future SDK update must not receive a patch designed for another build.
    // Automatically provision the exact validated official build when needed.
    const directory = path.join(this.runtime.sdk, `apk-preview-software-${this.build.version}`);
    return locked(`${directory}.lock`, signal, async () => {
      const root = path.join(directory, 'emulator');
      if (await this.matches(path.join(root, qemuRelative), this.build.originalSha256)) { return root; }
      const staging = `${directory}.installing`;
      await fs.rm(staging, { recursive: true, force: true });
      await fs.mkdir(staging, { recursive: true });
      try {
        const archive = path.join(staging, 'emulator.zip');
        await transfer({ uri: this.build.url }, archive, value => progress('下载 Windows 软件运行环境', value), signal,
          { algorithm: 'sha256', value: this.build.archiveSha256 }, this.build.size);
        progress('正在解压 Windows 软件运行环境');
        await extractZip(archive, staging, signal);
        await fs.rm(archive);
        if (!await this.matches(path.join(staging, 'emulator', qemuRelative), this.build.originalSha256)) { throw new Error('Windows 软件运行环境内容校验失败。'); }
        aborted(signal);
        await fs.rm(directory, { recursive: true, force: true });
        await fs.rename(staging, directory);
        return root;
      } finally { await fs.rm(staging, { recursive: true, force: true }); }
    });
  }
}
