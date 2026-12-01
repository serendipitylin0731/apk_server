import { Component, components } from './sdk';
import { DOMParser } from '@xmldom/xmldom';

export interface Archive {
  packagePath: string; name: string; url: string; size: number;
  checksum: { algorithm: string; value: string }; license: string;
}
type XmlElement = ReturnType<ReturnType<DOMParser['parseFromString']>['createElement']>;
const elements = (element: XmlElement, tag: string): XmlElement[] => Array.from(element.getElementsByTagName('*')).filter(e => e.localName === tag);
const first = (element: XmlElement, tag: string): XmlElement | undefined => elements(element, tag)[0];
const text = (element: XmlElement, tag: string): string => first(element, tag)?.textContent?.trim() ?? '';
export function host(platform = process.platform, arch = process.arch): { os: string; abi: string; arm: boolean } {
  if (!['win32', 'linux', 'darwin'].includes(platform) || (arch !== 'x64' && !(platform === 'darwin' && arch === 'arm64'))) {
    throw new Error(`暂不支持 ${platform}/${arch}。支持 Windows x64、Linux x64、macOS Intel / Apple Silicon。`);
  }
  return { os: platform === 'darwin' ? 'macosx' : platform === 'win32' ? 'windows' : 'linux', abi: arch === 'arm64' ? 'arm64-v8a' : 'x86_64', arm: arch === 'arm64' };
}
export function parseRepository(xml: string, base: string, platform = process.platform, arch = process.arch): Archive[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) { throw new Error('仓库 XML 包含不支持的外部实体。'); }
  const document = new DOMParser({ onError: level => { if (level !== 'warning') { throw new Error('Android 仓库 XML 格式错误。'); } } }).parseFromString(xml, 'application/xml');
  const root = document.documentElement;
  if (!root) { throw new Error('Android 仓库为空。'); }
  const target = host(platform, arch);
  const licenses = new Map(elements(root, 'license').map(e => [e.getAttribute('id'), e.textContent ?? '']));
  const packages: Archive[] = [];
  for (const pkg of elements(root, 'remotePackage')) {
    if (first(pkg, 'obsolete') || first(pkg, 'preview') || (first(pkg, 'channelRef')?.getAttribute('ref') ?? 'channel-0') !== 'channel-0') { continue; }
    const packagePath = pkg.getAttribute('path') ?? '';
    const choices = elements(pkg, 'archive').filter(archive => {
      const os = text(archive, 'host-os');
      if (os && os !== target.os) { return false; }
      const hostArch = text(archive, 'host-arch');
      const url = text(archive, 'url');
      const arm = /aarch64|arm64/.test(hostArch || url);
      if (packagePath === 'emulator') { return arm === target.arm; }
      if (hostArch) { return target.arm ? /aarch64|arm64|universal/.test(hostArch) : /x86_64|x64|x86|universal/.test(hostArch); }
      return true;
    });
    const archive = choices[0]; if (!archive) { continue; }
    const complete = first(archive, 'complete'); if (!complete) { continue; }
    const checksum = first(complete, 'checksum');
    const value = checksum?.textContent?.trim() ?? '';
    const algorithm = (checksum?.getAttribute('type') || (value.length === 40 ? 'sha1' : 'sha256')).replace('-', '').toLowerCase();
    const size = Number(text(complete, 'size'));
    const url = new URL(text(complete, 'url'), base);
    const license = licenses.get(first(pkg, 'uses-license')?.getAttribute('ref') ?? '');
    if (url.protocol !== 'https:' || url.hostname !== 'dl.google.com' || !license || !Number.isSafeInteger(size) || size <= 0
      || !['sha1', 'sha256'].includes(algorithm) || !new RegExp(`^[a-f0-9]{${algorithm === 'sha1' ? 40 : 64}}$`, 'i').test(value)) { continue; }
    packages.push({ packagePath, name: text(pkg, 'display-name'), url: url.href, size, checksum: { algorithm, value }, license });
  }
  return packages;
}
export function selectPackages(repository: Archive[], images: Archive[], api: number, abi: string, needed: readonly Component[] = components): Archive[] {
  return needed.map(kind => {
    let pkg: Archive | undefined;
    if (kind === 'system-images') { pkg = images.find(p => p.packagePath === `system-images;android-${api};google_apis;${abi}`); }
    else if (kind === 'build-tools') {
      pkg = repository.filter(p => /^build-tools;\d+\.\d+\.\d+$/.test(p.packagePath))
        .sort((a, b) => b.packagePath.localeCompare(a.packagePath, 'en', { numeric: true }))[0];
    } else { pkg = repository.find(p => p.packagePath === kind); }
    if (!pkg) { throw new Error(`官方仓库没有完整的 Android ${api} / ${abi} 运行环境，缺少 ${kind}。`); }
    return pkg;
  });
}
