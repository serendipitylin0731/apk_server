import { ChildProcessWithoutNullStreams } from 'node:child_process';

// Keep only the newest complete frame while the extension is sending a previous
// one. The raw stream is confined to the device host and never written to disk.
export class DisplayStream {
  readonly format = 'rgb' as const;
  private partial: Buffer;
  private filled = 0;
  private latest?: Buffer;
  private received = false;
  private closed = false;
  private expiry?: NodeJS.Timeout;
  private startup: NodeJS.Timeout;
  constructor(readonly width: number, readonly height: number, private readonly child: ChildProcessWithoutNullStreams,
    onFrame: () => void, private readonly onClose: (available: boolean, paused: boolean) => void) {
    this.partial = Buffer.allocUnsafe(width * height * 3);
    this.startup = setTimeout(() => this.stop(), 1400);
    this.touch();
    child.stderr.resume();
    child.stdout.on('data', (chunk: Buffer) => {
      let off = 0;
      while (!this.closed && off < chunk.length) {
        const n = chunk.copy(this.partial, this.filled, off, off + this.partial.length - this.filled);
        off += n; this.filled += n;
        if (this.filled === this.partial.length) {
          this.latest = this.partial; this.received = true; clearTimeout(this.startup);
          this.partial = Buffer.allocUnsafe(this.partial.length); this.filled = 0;
          onFrame();
        }
      }
    });
    child.once('error', () => this.stop());
    child.once('close', () => this.stop());
  }
  take(): Buffer | undefined {
    const frame = this.latest; this.latest = undefined; return frame;
  }
  touch(): void {
    clearTimeout(this.expiry); this.expiry = setTimeout(() => this.stop(), 1300);
  }
  stop(paused = false): void {
    if (this.closed) { return; }
    this.closed = true; clearTimeout(this.startup); clearTimeout(this.expiry);
    this.latest = undefined; this.child.kill(); this.onClose(this.received, paused);
  }
}
