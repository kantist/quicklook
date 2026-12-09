import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { BrowserPool, type PooledBrowser } from "../src/runtime/browser-pool.ts";

class FakeBrowser implements PooledBrowser {
  closed = false;
  private listeners: Array<() => void> = [];
  async close() {
    this.closed = true;
  }
  isConnected() {
    return !this.closed;
  }
  on(_event: "disconnected", listener: () => void) {
    this.listeners.push(listener);
  }
  crash() {
    this.closed = true;
    for (const listener of this.listeners) listener();
  }
}

function fakePool(options: { concurrency?: number; idleCloseMs?: number; failFirst?: boolean } = {}) {
  const launched: FakeBrowser[] = [];
  let fail = options.failFirst ?? false;
  const pool = new BrowserPool<FakeBrowser>({
    concurrency: options.concurrency ?? 1,
    idleCloseMs: options.idleCloseMs ?? 1_000,
    launch: async () => {
      await sleep(5);
      if (fail) {
        fail = false;
        throw new Error("launch failed");
      }
      const browser = new FakeBrowser();
      launched.push(browser);
      return browser;
    },
  });
  return { pool, launched };
}

test("starts no browser until the first job", async () => {
  const { pool, launched } = fakePool();
  assert.equal(launched.length, 0);
  assert.deepEqual(pool.state, { running: false, active: 0, queued: 0, launches: 0 });
  await pool.use(async () => undefined);
  assert.equal(launched.length, 1);
  await pool.dispose();
});

test("reuses one browser across jobs, also when they arrive together", async () => {
  const { pool, launched } = fakePool({ concurrency: 2 });
  const seen = await Promise.all(Array.from({ length: 5 }, () => pool.use(async (browser) => browser)));
  await pool.use(async () => undefined);
  assert.equal(launched.length, 1);
  assert.ok(seen.every((browser) => browser === launched[0]));
  await pool.dispose();
});

test("runs at most `concurrency` jobs at once, the rest in order", async () => {
  const { pool } = fakePool({ concurrency: 2 });
  let running = 0;
  let peak = 0;
  const order: number[] = [];
  await Promise.all(
    Array.from({ length: 6 }, (_, index) =>
      pool.use(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await sleep(10);
        order.push(index);
        running -= 1;
      }),
    ),
  );
  assert.equal(peak, 2);
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5]);
  await pool.dispose();
});

test("closes the browser after the idle time, and starts a new one for the next job", async () => {
  const { pool, launched } = fakePool({ idleCloseMs: 30 });
  await pool.use(async () => undefined);
  assert.equal(pool.state.running, true);
  await sleep(10);
  assert.equal(launched[0]!.closed, false, "still open within the idle time");
  await sleep(60);
  assert.equal(launched[0]!.closed, true);
  assert.equal(pool.state.running, false);

  await pool.use(async () => undefined);
  assert.equal(launched.length, 2);
  assert.equal(launched[1]!.closed, false);
  await pool.dispose();
  assert.equal(launched[1]!.closed, true);
});

test("a job that arrives within the idle time keeps the browser open", async () => {
  const { pool, launched } = fakePool({ idleCloseMs: 40 });
  await pool.use(async () => undefined);
  await sleep(25);
  await pool.use(async () => sleep(25));
  await sleep(25);
  assert.equal(launched.length, 1);
  assert.equal(launched[0]!.closed, false, "the idle time counts from the last job");
  await sleep(40);
  assert.equal(launched[0]!.closed, true);
  await pool.dispose();
});

test("does not close while a job runs, however long", async () => {
  const { pool, launched } = fakePool({ idleCloseMs: 10 });
  await pool.use(async () => sleep(50));
  assert.equal(launched[0]!.closed, false);
  await pool.dispose();
});

test("starts a new browser after a crash", async () => {
  const { pool, launched } = fakePool();
  await pool.use(async () => undefined);
  launched[0]!.crash();
  assert.equal(pool.state.running, false);
  await pool.use(async () => undefined);
  assert.equal(launched.length, 2);
  await pool.dispose();
});

test("a failed start fails the job and the next job tries again", async () => {
  const { pool, launched } = fakePool({ failFirst: true });
  await assert.rejects(pool.use(async () => undefined), /launch failed/);
  assert.equal(pool.state.running, false);
  assert.equal(pool.state.active, 0);
  await pool.use(async () => undefined);
  assert.equal(launched.length, 1);
  await pool.dispose();
});

test("a job's own failure frees its slot", async () => {
  const { pool } = fakePool();
  await assert.rejects(pool.use(async () => Promise.reject(new Error("boom"))), /boom/);
  assert.equal(await pool.use(async () => "next"), "next");
  await pool.dispose();
});

test("dispose closes the browser, fails waiting jobs and refuses new ones", async () => {
  const { pool, launched } = fakePool({ concurrency: 1 });
  const first = pool.use(async () => sleep(20));
  const waiting = pool.use(async () => "never");
  await sleep(10);
  await pool.dispose();
  assert.equal(launched[0]!.closed, true);
  await assert.rejects(waiting, /disposed/);
  await first.catch(() => undefined);
  await assert.rejects(pool.use(async () => undefined), /disposed/);
});

test("refuses a concurrency below one", () => {
  assert.throws(() => new BrowserPool({ concurrency: 0, idleCloseMs: 1, launch: async () => new FakeBrowser() }), RangeError);
});
