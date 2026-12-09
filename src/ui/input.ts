import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";

/**
 * Line input shared by the REPL and the approval prompt. readline's question()
 * cannot interleave with an async loop over the same stream, so incoming lines
 * are queued and handed to whoever asks next.
 */
export class LineReader {
  private readonly rl: Interface;
  private readonly queued: string[] = [];
  private readonly waiters: Array<(line: string | null) => void> = [];
  private closed = false;

  constructor(input: Readable, output: Writable, terminal: boolean) {
    this.rl = createInterface({ input, output, terminal });
    this.rl.on("line", (line) => {
      const waiter = this.waiters.shift();
      if (waiter) waiter(line);
      else this.queued.push(line);
    });
    this.rl.on("close", () => {
      this.closed = true;
      for (const waiter of this.waiters.splice(0)) waiter(null);
    });
  }

  /**
   * Resolve the next line, or null on EOF. When `signal` aborts, the waiter is
   * removed instead of left queued, so a later line is not swallowed by a
   * prompt that already gave up.
   */
  next(signal?: AbortSignal): Promise<string | null> {
    const line = this.queued.shift();
    if (line !== undefined) return Promise.resolve(line);
    if (this.closed || signal?.aborted) return Promise.resolve(null);

    return new Promise((resolve) => {
      const waiter = (value: string | null) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        resolve(null);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  close(): void {
    this.rl.close();
  }
}
