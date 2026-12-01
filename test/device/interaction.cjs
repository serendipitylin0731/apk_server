// Exercise the packaged editor logic and Webview against an isolated real Android
// device. Only the VS Code host API and its message transport are substituted.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const { performance } = require('node:perf_hooks');
const { crc32 } = require('node:zlib');
const { chromium } = require('playwright-core');
const { DOMParser } = require('@xmldom/xmldom');
const project = path.resolve(process.env.PREVIEW_PROJECT || path.join(__dirname, '../..'));
const version = require(path.join(project, 'package.json')).version;
const apk = path.resolve(process.argv[2]);
const baseline = version === '0.4.1';
const noOp = { dispose() {} };
const file = (fsPath) => ({ scheme: 'file', fsPath, path: fsPath, toString: () => 'file://' + fsPath });

// Saving a large snapshot can leave recent Linux pressure averages elevated.
// Model a new manual request only after the configured admission check passes.
async function waitForMemoryAdmission() {
  if (process.env.WSL_DISTRO_NAME !== 'ci-guard-check') return;
  const { checkWslAdmission } = require(path.join(project, 'dist/wsl-memory'));
  const started = Date.now();
  for (;;) {
    try { checkWslAdmission(); return; }
    catch (error) {
      if (Date.now() - started >= 90000 || !/Linux 内存持续阻塞/.test(error.message)) throw error;
      console.log('Waiting for pressure to subside before requesting another preview:', error.message);
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }
}

async function protectedDeviceMemory() {
  const unit = 'apk-preview-emulator.service';
  const group = execFileSync('systemctl', ['--user', 'show', unit, '-p', 'ControlGroup', '--value'], { encoding: 'utf8' }).trim();
  assert.equal(path.basename(group), unit);
  const read = name => fs.readFile(path.join('/sys/fs/cgroup', group, name), 'utf8');
  const pids = (await read('cgroup.procs')).trim().split(/\s+/);
  const names = await Promise.all(pids.map(pid => fs.readFile('/proc/' + pid + '/comm', 'utf8').catch(() => '')));
  assert.ok(names.some(name => name.startsWith('qemu-system')), 'the live Android QEMU must belong to the limited service');
  assert.equal(Number(await read('memory.max')), 4 * 1024 ** 3);
  assert.equal(Number(await read('memory.swap.current')), 0);
  return Math.ceil(Number(await read('memory.peak')) / 1024 ** 2);
}

async function exercisePreviewSize(page) {
  await page.locator('header img.logo').evaluate(img => img.decode());
  const screen = page.locator('#screen');
  const initial = (await screen.boundingBox()).width;
  assert.ok(initial > 400, `portrait preview is ${initial}px wide at 1280×960`);
  const expand = page.locator('#expand-preview');
  await expand.click();
  await page.waitForFunction(width =>
    document.querySelector('#expand-preview').getAttribute('aria-expanded') === 'true' &&
    document.querySelector('#screen').getBoundingClientRect().width > width + 1, initial);
  const expanded = (await screen.boundingBox()).width;
  await expand.click();
  await page.waitForFunction(width =>
    document.querySelector('#expand-preview').getAttribute('aria-expanded') === 'false' &&
    Math.abs(document.querySelector('#screen').getBoundingClientRect().width - width) < 1, initial);
  return { portraitWidthPx: initial, expandedWidthPx: expanded };
}

async function inspectAndroidEditor(session) {
  const snapshot = '/data/local/tmp/apk-preview-probe-ui.xml';
  await session.adb(['shell', 'uiautomator', 'dump', snapshot], undefined, 12000);
  const xml = await session.adb(['shell', 'cat', snapshot], undefined, 3000);
  const nodes = new DOMParser().parseFromString(xml.toString(), 'application/xml').getElementsByTagName('node');
  const app = Array.from(nodes).filter(node => node.getAttribute('package') === 'example.apkpreview.gestures');
  const editor = app.find(node => node.getAttribute('class') === 'android.widget.EditText');
  if (!editor) return { missing: true, packages: [...new Set(Array.from(nodes, node => node.getAttribute('package')))] };
  const scroll = app.find(node => node.getAttribute('class') === 'android.widget.ScrollView');
  const scrollState = /^scrollY=(\d+)$/.exec(scroll?.getAttribute('content-desc'));
  return { text: editor.getAttribute('text'), focused: editor.getAttribute('focused'),
    bounds: editor.getAttribute('bounds'), scrollBounds: scroll?.getAttribute('bounds').match(/-?\d+/g)?.map(Number),
    scrollY: scrollState ? Number(scrollState[1]) : undefined };
}

async function exerciseDesktopInput(page, color, origin, session, result) {
  const screen = page.locator('#screen');
  await screen.scrollIntoViewIfNeeded();
  const rect = await screen.boundingBox();
  const x = rect.x + rect.width / 2;
  await page.mouse.click(x, rect.y + rect.height / 2);
  await color([0x31, 0x69, 0x44]); // Android field received the tap.
  const expectText = async (value, since) => {
    const crc = crc32(Buffer.from(value, 'utf8'));
    try {
      await color([(crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255]);
    } catch (cause) {
      throw new Error('Android text field did not display ' + JSON.stringify(value), { cause });
    }
    const visibleMs = Math.round(performance.now() - since);
    const editor = await inspectAndroidEditor(session);
    assert.equal(editor.text, value, 'text from Android accessibility');
    return visibleMs;
  };
  await page.keyboard.type('Rail 7');
  await expectText('Rail 7');

  const cdp = await page.context().newCDPSession(page);
  const firstInput = performance.now();
  try {
    await cdp.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 });
    await cdp.send('Input.imeSetComposition', { text: '你好', selectionStart: 2, selectionEnd: 2 });
    await cdp.send('Input.insertText', { text: '你好' });
  } finally {
    await cdp.detach();
  }
  result.firstChineseMs = await expectText('Rail 7你好', firstInput);
  let prefix = 'Rail 7你好';
  result.nextChineseMs = [];
  for (const word of ['北京', '上海', '车站']) {
    const since = performance.now();
    await page.keyboard.insertText(word);
    prefix += word;
    result.nextChineseMs.push(await expectText(prefix, since));
  }

  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await page.evaluate(() => navigator.clipboard.writeText(' /车票 42!'));
  await page.keyboard.press('Control+v');
  await expectText(prefix + ' /车票 42!');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Backspace');
  await expectText(prefix + ' /车票 4!');
  await page.keyboard.press('Delete');
  await expectText(prefix + ' /车票 4');
  await page.keyboard.press('Enter');
  await color([0x93, 0x4f, 0xa1]);
  const editor = await inspectAndroidEditor(session);
  assert.equal(editor.text, prefix + ' /车票 4', 'single-line Android field handled Enter');

  // Android can keep its software keyboard open after typing. Use the actual visible list.
  assert.equal(editor.scrollBounds?.length, 4, 'native ScrollView bounds are available');
  const [left, top, right, bottom] = editor.scrollBounds;
  const size = await screen.evaluate(element => ({ width: element.width, height: element.height }));
  await page.mouse.move(rect.x + rect.width * (left + right) / (2 * size.width),
    rect.y + rect.height * (top + bottom) / (2 * size.height));
  const offsets = [];
  let previous = editor.scrollY;
  assert.ok(Number.isInteger(previous), 'initial Android scroll offset');
  for (const direction of [1, 1, -1, -1]) {
    const initial = await page.evaluate(() => window.deliveredWheelY);
    for (let i = 0; i < 4; i++) await page.mouse.wheel(0, direction * 80);
    // Chromium and the Webview can coalesce events. Wait for the entire burst to enter
    // the host queue, then inspect the settled native offset and the corresponding frame.
    const distance = 4 * 80 * size.height / rect.height;
    await page.waitForFunction(({ initial, direction, distance }) =>
      direction * (window.deliveredWheelY - initial) >= distance - 1, { initial, direction, distance });
    await session.control;
    const { scrollY } = await inspectAndroidEditor(session);
    assert.ok(direction * (scrollY - previous) > 16, `wheel direction ${direction} moved ${previous} to ${scrollY}`);
    await page.waitForFunction(expected => {
      const pixel = window.probePixel();
      if (!pixel || Math.abs(pixel[0] - 0x35) > 2) return false;
      const offset = (Math.round(pixel[1] / 8) << 8) + pixel[2];
      return Math.abs(offset - expected) <= 2;
    }, scrollY, { timeout: 10000, polling: 20 });
    offsets.push(scrollY);
    previous = scrollY;
  }
  return offsets;
}

async function main() {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-gesture-device-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome',
    headless: true
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  const messages = [];
  let editor, receive, html, extension, origin, preview;
  const inputActions = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html');
      return res.end(html);
    }
    const mime = {
      '/media/preview.js': 'application/javascript', '/media/preview.css': 'text/css', '/media/icon.png': 'image/png'
    }[req.url];
    if (!mime) {
      res.statusCode = 404;
      return res.end();
    }
    res.setHeader('content-type', mime);
    res.end(await fs.readFile(path.join(project, req.url.slice(1))));
  });
  const result = { baseline, version, interactionFrames: 0 };
  const folders = ['first', 'second'].map((name) => path.join(work, name));
  const sources = folders.map((dir) => path.join(dir, 'probe.apk'));
  for (const [i, dir] of folders.entries()) {
    await fs.mkdir(dir);
    await fs.copyFile(apk, sources[i]);
  }
  const vscode = {
    Uri: { file, joinPath: (base, ...parts) => file(path.join(base.fsPath, ...parts)) },
    ProgressLocation: { Notification: 15 },
    commands: { registerCommand: () => noOp },
    workspace: {
      isTrusted: true,
      workspaceFolders: folders.map((dir) => ({ uri: file(dir) })),
      getWorkspaceFolder: (uri) => ({ uri: file(path.dirname(uri.fsPath)) }),
      onDidChangeConfiguration: () => noOp,
      getConfiguration: () => ({ get: (k, d) => (k === 'acceleration' ? 'hardware' : d) })
    },
    window: {
      state: { focused: true },
      registerCustomEditorProvider: (_v, provider) => {
        editor = provider;
        return noOp;
      },
      createOutputChannel: () => ({
        ...noOp,
        appendLine: (v) => {
          if (/显示服务|启动 Android|Boot completed in|ERROR|Android 命令|画面刷新|crash|disk space|截图|Failed|快照|signal|terminated|offline|无法获取/i.test(v))
            console.log(v.slice(0, 220));
        }
      }),
      showInformationMessage: async () => {},
      showErrorMessage: async (v) => {
        console.error(v);
      },
      withProgress: (_opts, run) =>
        run(
          {
            report: (e) => {
              if (e.message) messages.push(e.message);
            }
          },
          { onCancellationRequested: () => noOp }
        )
    }
  };
  const loader = Module._load;
  try {
    Module._load = function (id, ...args) {
      return id === 'vscode' ? vscode : loader.call(this, id, ...args);
    };
    extension = require(path.join(project, 'dist/extension'));
  } finally {
    Module._load = loader;
  }

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = 'http://127.0.0.1:' + server.address().port;
    await page.exposeFunction('toHost', (msg) => {
      if (msg.command === 'input') {
        inputActions.push(msg.action);
        if (inputActions.length > 18) inputActions.shift();
      }
      return receive?.(msg);
    });
    await page.addInitScript(() => {
      const draw = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function (...args) {
        if (this.canvas.id === 'screen' && window.dragFrames !== undefined) window.dragFrames++;
        return draw.apply(this, args);
      };
      window.deliveredWheelY = 0;
      window.acquireVsCodeApi = () => ({ postMessage: msg => {
        const delivered = window.toHost(msg);
        if (msg.action?.type === 'wheel') delivered.then(() => { window.deliveredWheelY += msg.action.deltaY; });
        return delivered;
      } });
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      window.probePixel = () => {
        const failure = document.querySelector('#error');
        if (failure && !failure.hidden && failure.textContent) throw new Error(failure.textContent);
        const img = document.querySelector('#screen');
        if (!img || img.closest('[hidden]')) return;
        const w = img instanceof HTMLCanvasElement ? img.width : img.naturalWidth;
        const h = img instanceof HTMLCanvasElement ? img.height : img.naturalHeight;
        if (!w || !h) return;
        // Android's IME can shrink the top panel to less than a quarter of the screen.
        ctx.drawImage(img, Math.floor(w / 2), Math.floor(h * 0.15), 1, 1, 0, 0, 1, 1);
        return ctx.getImageData(0, 0, 1, 1).data;
      };
    });
    const activate = () => {
      const subscriptions = [];
      extension.activate({
        subscriptions,
        extensionUri: file(project),
        globalStorageUri: file(path.join(work, 'settings')),
        globalState: { get: () => undefined, update: async () => {} }
      });
      // Access the isolated ADB connection solely to inspect the real test app.
      preview = subscriptions.find(item => typeof item.bind === 'function' && typeof item.shutdown === 'function');
    };
    activate();
    const open = async (source) => {
      let disposePanel;
      const panel = {
        visible: true,
        onDidDispose: (fn) => {
          disposePanel = fn;
          return noOp;
        },
        onDidChangeViewState: () => noOp,
        dispose() {
          disposePanel?.();
        },
        webview: {
          get html() {
            return html;
          },
          set html(value) {
            html = value;
          },
          cspSource: origin,
          asWebviewUri: (u) => origin + '/' + path.relative(project, u.fsPath),
          onDidReceiveMessage: (fn) => {
            receive = fn;
            return noOp;
          },
          postMessage: async (msg) => {
            if (page.url() !== origin + '/') return false;
            // Playwright's JSON bridge stands in for VS Code's ArrayBuffer transfer.
            if (msg.bytes instanceof ArrayBuffer) {
              const bytes = Buffer.from(msg.bytes);
              if (bytes.readUInt32BE(16) !== msg.width) result.interactionFrames++;
              msg = { ...msg, bytes: undefined, fixtureBytes: bytes.toString('base64') };
            }
            await page.evaluate((m) => {
              if (m.fixtureBytes) {
                m.bytes = Uint8Array.from(atob(m.fixtureBytes), (c) => c.charCodeAt(0)).buffer;
                delete m.fixtureBytes;
              }
              window.postMessage(m, '*');
            }, msg);
            return true;
          }
        }
      };
      await page.goto('about:blank');
      await editor.resolveCustomEditor({ uri: file(source) }, panel);
      await page.goto(origin);
      await page.waitForFunction(value => document.querySelector('#source')?.textContent === value, source);
    };
    const color = async (expected, timeout = 10000) => {
      await page.waitForFunction(
        (value) => {
          const pixel = window.probePixel();
          return pixel && value.some(rgb => rgb.every((v, i) => Math.abs(pixel[i] - v) < 10));
        },
        Array.isArray(expected[0]) ? expected : [expected],
        { timeout, polling: 20 }
      );
    };
    const blue = [18, 52, 86],
      green = [0, 204, 34],
      pink = [255, 0, 102],
      orange = [255, 170, 0];
    await open(sources[0]);
    await waitForMemoryAdmission();
    const start = performance.now();
    await page.locator('#load').click();
    await color(blue, 240000);
    result.firstAppFrameMs = Math.round(performance.now() - start);
    console.log('Cold start', result.firstAppFrameMs);
    if (!process.env.PREVIEW_PROJECT) result.layout = await exercisePreviewSize(page);
    const target = page.locator('#screen');
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox(),
      x = box.x + box.width / 2,
      y = box.y + box.height / 4;
    result.tapToVisibleMs = [];
    for (let i = 0; i < 6; i++) {
      const t = performance.now();
      await page.mouse.click(x, y);
      try {
        await color(i % 2 === 0 ? green : blue, 4000);
      } catch (error) {
        if (!baseline) throw error;
        result.tapTimedOut = true;
        break;
      }
      result.tapToVisibleMs.push(Math.round(performance.now() - t));
    }
    const switchStart = performance.now();
    await open(sources[1]);
    await page.locator('#load').click();
    await color([blue, green], 120000);
    result.workspaceSwitchToFrameMs = Math.round(performance.now() - switchStart);
    if (!baseline) {
      for (const mode of ['phone', 'tablet']) {
        if (mode === 'tablet') {
          await page.locator('#tablet').click();
          await page.waitForFunction(() => {
            const screen = document.querySelector('#screen');
            return screen.width > screen.height && !document.querySelector('#tablet').disabled;
          });
        }
        await target.scrollIntoViewIfNeeded();
        const rect = await target.boundingBox();
        const center = rect.x + rect.width / 2;
        await page.mouse.move(center, rect.y + rect.height * 0.25);
        await page.mouse.down();
        const downAt = performance.now();
        try {
          await color(pink, 4000);
        } finally {
          await page.mouse.up();
        }
        const longPressMs = Math.round(performance.now() - downAt);
        await page.mouse.move(center, rect.y + rect.height * 0.88);
        await page.mouse.down();
        try {
          await page.evaluate(() => { window.dragFrames = 0; window.dragStart = performance.now(); });
          for (let i = 1; i <= 36; i++) {
            await page.mouse.move(center, rect.y + rect.height * (0.88 - i * 0.009));
            await new Promise((resolve) => setTimeout(resolve, 30));
          }
          await color(orange, 4000);
        } finally {
          await page.mouse.up();
        }
        const dragFps = await page.evaluate(() => {
          const fps = window.dragFrames * 1000 / (performance.now() - window.dragStart);
          delete window.dragFrames;
          return Math.round(fps * 10) / 10;
        });
        result[mode] = { longPressBeforeReleaseMs: longPressMs, scrolledBeforeRelease: true, dragFps };
      }
      assert.ok(result.interactionFrames > 0, 'the Android 15 device delivered streamed interaction frames');
      // Save the same portrait profile for both versions before comparing restart.
      await page.locator('#phone').click();
      await page.waitForFunction(() => {
        const screen = document.querySelector('#screen');
        return screen.width < screen.height && !document.querySelector('#phone').disabled;
      });
      await color([orange, blue, green, pink]);
    }
    if (process.env.WSL_DISTRO_NAME === 'ci-guard-check') result.coldGroupPeakMiB = await protectedDeviceMemory();
    await extension.deactivate();
    await page.goto('about:blank');
    messages.length = 0;
    activate();
    await open(sources[0]);
    await waitForMemoryAdmission();
    const reopenAt = performance.now();
    await page.locator('#load').click();
    await color([blue, green, pink, orange], 120000);
    result.reopenToFrameMs = Math.round(performance.now() - reopenAt);
    result.requestedQuickBoot = messages.includes('正在恢复 Android 设备快照');
    if (!baseline && preview.session && /^0\.(?:6|7)\./.test(version)) {
      result.wheelOffsetsDownDownUpUpPx = await exerciseDesktopInput(page, color, origin, preview.session, result);
      result.directInput = ['typing', 'Chinese IME', 'paste', 'cursor', 'backspace', 'delete', 'enter'];
    }
    if (process.env.WSL_DISTRO_NAME === 'ci-guard-check') result.reopenGroupPeakMiB = await protectedDeviceMemory();
    console.log('DEVICE_RESULT', JSON.stringify(result));
    if (process.env.GITHUB_STEP_SUMMARY)
      await fs.appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        '\n```json\n' + JSON.stringify(result, null, 2) + '\n```\n'
      );
  } catch (error) {
    console.error('Partial measurements:', JSON.stringify(result));
    console.error('Recent progress:', messages.slice(-6));
    console.error('Recent host input:', JSON.stringify(inputActions));
    console.error('Browser diagnostics:', await page.evaluate(() => ({
      focused: document.activeElement?.id,
      focusedTag: document.activeElement?.tagName,
      textBuffer: document.querySelector('#device-input')?.value,
      pixel: Array.from(window.probePixel() || [])
    })).catch(e => e.message));
    if (preview?.session) {
      console.error('Android editor:', await inspectAndroidEditor(preview.session).catch(e => e.message));
      const probeLog = await preview.session.adb(['shell', 'logcat', '-d', '-v', 'brief', '-s', 'ApkPreviewProbe:I'], undefined, 4000).catch(e => e.message);
      console.error('Android probe events:', probeLog.toString().trim().split('\n').slice(-12).join('\n'));
    }
    console.error(
      'Webview error:',
      await page
        .locator('#error')
        .textContent({ timeout: 1000 })
        .catch(() => null)
    );
    throw error;
  } finally {
    await extension.deactivate();
    await browser.close();
    server.close();
    await fs.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
