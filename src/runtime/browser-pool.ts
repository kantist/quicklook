import { QuicklookRenderError } from "../errors.js";

/** What the pool needs of a browser: Playwright's `Browser` fits, and so does a test's stand-in. */
export interface PooledBrowser {
  close(): Promise<void>;
  isConnected(): boolean;
  on?(event: "disconnected", listener: () => void): unknown;
}

export interface BrowserPoolOptions<TBrowser extends PooledBrowser> {
  /** Starts the browser: called on the first job, and again on a job after the browser closed (idle, crash). */
  launch: () => Promise<TBrowser>;
  /** Jobs that run at once in the one browser; the rest wait their turn in order. */
  concurrency: number;
  /** The browser closes this long after its last job ends with nothing waiting. */
  idleCloseMs: number;
}

export interface BrowserPoolState {
  /** A browser is open or starting. */
  running: boolean;
  active: number;
  queued: number;
  /** Browsers started over the pool's life. */
  launches: number;
}

/**
 * One browser shared across jobs, started only when a job needs it and closed again once it has been idle a while:
 * Chromium holds hundreds of megabytes, so a server that draws no document never runs one, and one that drew a few
 * gives the memory back. At most `concurrency` jobs run in it at once.
 */
export class BrowserPool<TBrowser extends PooledBrowser> {
  private readonly options: BrowserPoolOptions<TBrowser>;
  private browser: Promise<TBrowser> | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private active = 0;
  private launches = 0;
  private disposed = false;
  private readonly waiting: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

  constructor(options: BrowserPoolOptions<TBrowser>) {
    if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
      throw new RangeError("concurrency must be a positive integer.");
    }
    if (!Number.isFinite(options.idleCloseMs) || options.idleCloseMs < 0) {
      throw new RangeError("idleCloseMs must be zero or more.");
    }
    this.options = options;
  }

  get state(): BrowserPoolState {
    return { running: this.browser !== undefined, active: this.active, queued: this.waiting.length, launches: this.launches };
  }

  /** Runs `job` with the shared browser once a slot is free. */
  async use<T>(job: (browser: TBrowser) => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await job(await this.ensureBrowser());
    } finally {
      this.release();
    }
  }

  /** Closes the browser now and refuses new jobs; jobs still waiting fail. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    for (const waiter of this.waiting.splice(0)) waiter.reject(new QuicklookRenderError("The renderer was disposed."));
    await this.closeBrowser();
  }

  private acquire(): Promise<void> {
    if (this.disposed) return Promise.reject(new QuicklookRenderError("The renderer was disposed."));
    this.clearIdleTimer();
    if (this.active < this.options.concurrency) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) {
      // The slot passes straight on: `active` stays as it is.
      next.resolve();
      return;
    }
    this.active -= 1;
    if (this.active === 0 && !this.disposed) this.scheduleIdleClose();
  }

  private ensureBrowser(): Promise<TBrowser> {
    if (this.browser) return this.browser;
    this.launches += 1;
    const launching = this.options.launch().then(
      (browser) => {
        // A browser that crashed or was closed from outside is started again by the next job.
        browser.on?.("disconnected", () => {
          if (this.browser === launching) this.browser = undefined;
        });
        return browser;
      },
      (error: unknown) => {
        if (this.browser === launching) this.browser = undefined;
        throw error;
      },
    );
    this.browser = launching;
    return launching;
  }

  private scheduleIdleClose(): void {
    this.clearIdleTimer();
    if (!this.browser) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.active === 0) void this.closeBrowser();
    }, this.options.idleCloseMs);
    // An idle browser never keeps the process alive.
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private async closeBrowser(): Promise<void> {
    const closing = this.browser;
    this.browser = undefined;
    if (!closing) return;
    const browser = await closing.catch(() => undefined);
    await browser?.close().catch(() => undefined);
  }
}
