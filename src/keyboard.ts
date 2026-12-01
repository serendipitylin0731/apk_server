import * as path from 'node:path';
import { delay } from './io';
import { aborted, message } from './types';

export const keyboardPackage = 'io.github.apkpreview.keyboard';
const ime = keyboardPackage + '/.PreviewKeyboard';
const fullIme = keyboardPackage + '/' + keyboardPackage + '.PreviewKeyboard';
const isHelper = (id: string) => id === ime || id === fullIme;
const receiver = "'" + ime + "$CommitReceiver'";
export const keyboardSha256 = '4545fea4f5ce22aed2a1a7e77741f6ad7cddff726a7c6ff49edaeb1df93b2b2d';
type Adb = (args: string[], signal?: AbortSignal, timeout?: number) => Promise<Buffer>;

const keys = new Map(Object.entries({
  back: '4', home: '3', recent: '187', enter: '66', delete: '67',
  Enter: '66', Backspace: '67', Delete: '112', Escape: '111', Tab: '61',
  ArrowUp: '19', ArrowDown: '20', ArrowLeft: '21', ArrowRight: '22',
  Home: '122', End: '123', PageUp: '92', PageDown: '93',
}));

export function androidKey(key: string | undefined): string {
  const code = key && keys.get(key);
  if (!code) { throw new Error('无效的按键。'); }
  return code;
}

export function canUseInputText(text: string): boolean {
  // Android's shell input command rewrites the literal sequence "%s" to a space.
  return text.length <= 64 && /^[\x20-\x7e]+$/.test(text) && !text.includes('%s');
}

export class GuestKeyboard {
  private installation?: Promise<void>;
  private registeredId?: string;
  private active = false;
  private restoreIme?: string;
  private disableIme?: string;
  constructor(private readonly adb: Adb, private readonly matchesInstalled: (pkg: string, hash: string, signal: AbortSignal) => Promise<boolean>) {}

  warm(signal: AbortSignal): Promise<void> {
    return this.installation ??= this.install(signal).catch(error => { this.installation = undefined; throw error; });
  }

  private async install(signal: AbortSignal): Promise<void> {
    if (!await this.matchesInstalled(keyboardPackage, keyboardSha256, signal)) {
      const file = path.resolve(__dirname, '..', 'native', 'android', 'keyboard.apk');
      const result = await this.adb(['install', '-r', file], signal, 120_000);
      if (!/^Success\s*$/m.test(result.toString())) { throw new Error('虚拟设备未能安装插件自带的输入组件。'); }
    }
  }

  private async registered(signal: AbortSignal): Promise<string> {
    if (this.registeredId) { return this.registeredId; }
    // PackageManager can finish the install before the input method service
    // processes PACKAGE_ADDED. Keep the identifier as reported by Android.
    for (let pause = 100; ; pause = Math.min(500, pause * 2)) {
      aborted(signal);
      const list = await this.adb(['shell', 'ime', 'list', '-a', '-s'], signal);
      const id = list.toString().split(/\r?\n/).map(line => line.trim()).find(isHelper);
      if (id) { this.registeredId = id; return id; }
      await delay(pause, signal);
    }
  }

  private async configure(command: 'enable' | 'set', signal: AbortSignal): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      const id = await this.registered(signal);
      try {
        const output = await this.adb(['shell', 'ime', command, id], signal);
        if (/Unknown input method/i.test(output.toString())) { throw new Error(output.toString().trim()); }
        return id;
      } catch (error) {
        aborted(signal);
        if (!/Unknown input method/i.test(message(error))) { throw error; }
        this.registeredId = undefined;
        if (attempt >= 2) { throw error; }
        await delay(200 * (attempt + 1), signal);
      }
    }
  }

  async prepare(signal: AbortSignal): Promise<void> {
    if (this.active) { return; }
    await this.warm(signal);
    const original = (await this.adb(['shell', 'settings', 'get', 'secure', 'default_input_method'], signal)).toString().trim();
    if (!/^[\w.]+\/[\w.$]+$/.test(original)) { throw new Error('无法识别设备当前输入法。'); }
    const timeout = AbortSignal.timeout(20_000);
    const setup = AbortSignal.any([signal, timeout]);
    try {
      await this.registered(setup);
      if (!isHelper(original)) {
        const enabled = (await this.adb(['shell', 'ime', 'list', '-s'], setup)).toString().trim().split(/\r?\n/).some(isHelper);
        if (!enabled) { this.disableIme = await this.configure('enable', setup); }
        this.restoreIme = original;
        await this.configure('set', setup);
      }
      this.active = true;
    } catch (error) {
      await this.release();
      aborted(signal);
      if (timeout.aborted) { throw new Error('已安装键盘组件，等待 Android 注册并启用输入法超时。'); }
      throw error;
    }
  }

  async release(): Promise<void> {
    this.active = false;
    if (this.restoreIme) {
      await this.adb(['shell', 'ime', 'set', "'" + this.restoreIme + "'"], undefined, 5000);
      this.restoreIme = undefined;
    }
    if (this.disableIme) {
      await this.adb(['shell', 'ime', 'disable', this.disableIme], undefined, 5000);
      this.disableIme = undefined;
    }
  }

  async commit(text: string, signal: AbortSignal): Promise<void> {
    await this.prepare(signal);
    try {
      const data = Buffer.from(text, 'utf8').toString('base64');
      // The IME can bind after "ime set" returns. Retry only an explicit
      // no-editor response, never a timeout with an ambiguous commit result.
      for (let attempt = 0; attempt < 8; attempt++) {
        const output = await this.adb(['shell', 'am', 'broadcast', '--user', 'current', '--receiver-foreground', '--include-stopped-packages', '-n', receiver, '--es', 'payload', data], signal)
          .catch(() => { aborted(signal); throw new Error('Android 文字输入失败。'); });
        const result = /Broadcast completed: result=(\d+)\b/.exec(output.toString())?.[1];
        if (result === '1') { return; }
        if (result !== '2') { break; }
        await delay(60 * (attempt + 1), signal);
      }
      throw new Error('请先点击应用中的输入框，再输入文字。');
    } catch (error) {
      await this.release();
      throw error;
    }
  }
}
