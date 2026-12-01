import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as grpc from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';

export interface PreviewStream {
  readonly format: 'rgb' | 'png';
  readonly width: number;
  readonly height: number;
  take(): Buffer | undefined;
  touch(): void;
  stop(paused?: boolean): void;
}
interface Size { width: number; height: number }
interface Image { image: Buffer }
interface Controller extends grpc.Client {
  streamScreenshot(size: Size, headers: grpc.Metadata): grpc.ClientReadableStream<Image>;
  sendTouch(event: { touches: { x: number; y: number; pressure: number }[] }, headers: grpc.Metadata,
    options: grpc.CallOptions, callback: (error: grpc.ServiceError | null) => void): grpc.ClientUnaryCall;
}

let service: grpc.ServiceClientConstructor | undefined;
export class EmulatorDisplay {
  private constructor(private readonly client: Controller, private readonly headers: grpc.Metadata) {}
  // The emulator writes its own discovery file in a private, per-launch directory.
  // Match the port as well, and never log the discovery record or bearer token.
  static async connect(runtimeDir: string, port: number): Promise<EmulatorDisplay | undefined> {
    const dir = path.join(runtimeDir, 'avd', 'running');
    const files = await fs.readdir(dir).catch(() => []);
    for (const file of files.filter(f => /^pid_\d+(?:_info)?\.ini$/.test(f))) {
      const ini = await fs.readFile(path.join(dir, file), 'utf8').catch(() => '');
      if (Number(/^grpc\.port\s*=\s*(\d+)/m.exec(ini)?.[1]) !== port) { continue; }
      const token = /^grpc\.token\s*=\s*(\S+)/m.exec(ini)?.[1];
      if (!token) { continue; }
      if (!service) {
        const proto = path.resolve(__dirname, '../native/android/emulator-display.proto');
        const root = grpc.loadPackageDefinition(loadSync(proto)) as unknown as {android: {emulation: {control: {EmulatorController: grpc.ServiceClientConstructor}}}};
        service = root.android.emulation.control.EmulatorController;
      }
      const client = new service('127.0.0.1:' + port, grpc.credentials.createInsecure(), {
        'grpc.enable_http_proxy': 0, 'grpc.enable_retries': 0, 'grpc.max_receive_message_length': 8 * 1024 * 1024
      }) as unknown as Controller;
      const headers = new grpc.Metadata();
      headers.set('authorization', 'Bearer ' + token);
      return new EmulatorDisplay(client, headers);
    }
    return undefined;
  }
  stream(width: number, height: number, notify: () => void, closed: (paused: boolean) => void): PreviewStream {
    const maxEdge = 960;
    const factor = Math.min(1, maxEdge / Math.max(width, height));
    const call = this.client.streamScreenshot({ width: Math.round(width * factor), height: Math.round(height * factor) }, this.headers);
    let latest: Buffer | undefined, ended = false;
    const stop = (paused = false) => {
      if (ended) { return; }
      ended = true; clearTimeout(startup); call.cancel(); latest = undefined; closed(paused);
    };
    const startup = setTimeout(() => stop(), 3000);
    call.on('error', () => stop());
    call.on('end', () => stop());
    call.on('data', ({ image }: Image) => {
      if (ended || !image || image.length < 24) { return; }
      const w = image.readUInt32BE(16), h = image.readUInt32BE(20);
      // The SDK can return the physical panel when Android has a wm override
      // or a rotation lock. Use guest capture if the two coordinate spaces differ.
      if (!w || !h || Math.abs((w / h) / (width / height) - 1) > 0.015) { stop(); return; }
      clearTimeout(startup); latest = image; notify();
    });
    return { format: 'png', width, height, take() { const frame = latest; latest = undefined; return frame; },
      touch() { /* Frame changes are pushed for the lifetime of the visible panel. */ }, stop };
  }
  finger(x: number, y: number, pressed: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      this.client.sendTouch({ touches: [{ x, y, pressure: pressed ? 512 : 0 }] }, this.headers,
        { deadline: Date.now() + 1500 }, error => error ? reject(new Error('模拟器未确认触控事件。')) : resolve());
    });
  }
  close(): void { this.client.close(); }
}
