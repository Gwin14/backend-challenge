import { setTimeout as sleep } from 'node:timers/promises';
import type { AppLogger } from '../../application/ports/system';

export interface PollingWorkerOptions {
  name: string;
  intervalMs: number;
  /** One unit of work. Returns true when there is probably more work right now (skip the pause). */
  tick: () => Promise<boolean>;
  logger: AppLogger;
}

/**
 * Minimal scheduler for background loops (outbox publisher, pending-reference resolver).
 * Correctness never depends on how many of these run: every tick is a self-contained SQL transaction
 * with row-level claims, so N instances simply share the work.
 */
export class PollingWorker {
  private running = false;
  private loop: Promise<void> | undefined;
  private wake: AbortController | undefined;

  constructor(private readonly options: PollingWorkerOptions) {}

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.loop = this.run();
    this.options.logger.info({ worker: this.options.name }, 'worker started');
  }

  /** Stops scheduling new ticks and waits for the current one (bounded by `graceMs`). */
  async stop(graceMs: number): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    this.wake?.abort();
    const done = await Promise.race([(this.loop ?? Promise.resolve()).then(() => true), sleep(graceMs).then(() => false)]);
    this.options.logger.info({ worker: this.options.name, drained: done }, 'worker stopped');
  }

  private async run(): Promise<void> {
    let consecutiveFailures = 0;
    while (this.running) {
      let more = false;
      try {
        more = await this.options.tick();
        consecutiveFailures = 0;
      } catch (error) {
        consecutiveFailures += 1;
        this.options.logger.warn({ worker: this.options.name, err: error, consecutiveFailures }, 'worker tick failed');
      }
      if (!this.running) {
        break;
      }
      if (more && consecutiveFailures === 0) {
        continue;
      }
      const backoff = Math.min(this.options.intervalMs * 2 ** Math.min(consecutiveFailures, 5), 30_000);
      this.wake = new AbortController();
      await sleep(backoff, undefined, { signal: this.wake.signal }).catch(() => undefined);
    }
  }
}
