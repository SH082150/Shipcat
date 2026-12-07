import assert from "node:assert/strict";
import test from "node:test";

import { LimitService } from "../ui/main/services/limit.ts";
import type { LimitProfileRecord } from "../ui/main/services/limit.ts";
import type { QuotaQueryOutcome } from "../core/quota/script/types.ts";

function record(id: string, interval = 5, enabled = true): LimitProfileRecord {
  return {
    entry: { id, name: id },
    profile: {
      version: 1,
      providerId: `provider-${id}`,
      script: `return-${id}`,
      timeoutMs: 1000,
      enabled,
      queryIntervalMinutes: interval,
    },
  };
}

function outcome(id: string, amount: number): QuotaQueryOutcome {
  return {
    queryId: id,
    providerId: `provider-${id}`,
    ok: true,
    fetchedAt: amount,
    result: { balance: { amount, currency: "CNY" } },
  };
}

function environment() {
  let now = 1_000;
  const records = new Map<string, LimitProfileRecord>();
  const timers = new Set<{ callback: () => void; delay: number }>();
  return {
    records,
    now: () => now,
    advance(minutes: number) {
      now += minutes * 60_000;
    },
    schedule(callback: () => void, delay: number) {
      const timer = { callback, delay };
      timers.add(timer);
      return timer;
    },
    unschedule(timer: unknown) {
      timers.delete(timer as { callback: () => void; delay: number });
    },
    timerCount: () => timers.size,
    async fireNext() {
      const timer = [...timers].sort((a, b) => a.delay - b.delay)[0];
      assert.ok(timer, "应有待执行定时器");
      timers.delete(timer);
      timer.callback();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
    options() {
      return {
        list: () => [...records.values()].map((item) => item.entry),
        get: (id: string) => {
          const found = records.get(id);
          if (found === undefined) throw new Error("not found");
          return found;
        },
        now: () => now,
        schedule: (callback: () => void, delay: number) => {
          const timer = { callback, delay };
          timers.add(timer);
          return timer;
        },
        unschedule: (timer: unknown) => timers.delete(timer as { callback: () => void; delay: number }),
      };
    },
  };
}

test("LimitService：频率控制缓存，force 刷新，缓存命中不重复发事件", async () => {
  const env = environment();
  env.records.set("p1", record("p1", 5));
  let calls = 0;
  const fresh: string[] = [];
  const service = new LimitService({
    ...env.options(),
    execute: async (item) => outcome(item.entry.id, ++calls),
    onFresh: (event) => fresh.push(event.outcome.queryId),
  });

  assert.equal((await service.get("p1")).result?.balance?.amount, 1);
  assert.equal((await service.get("p1")).result?.balance?.amount, 1);
  assert.equal(calls, 1);
  assert.deepEqual(fresh, ["p1"]);

  env.advance(4);
  await service.get("p1");
  assert.equal(calls, 1);
  env.advance(1);
  assert.equal((await service.get("p1")).result?.balance?.amount, 2);
  assert.equal((await service.get("p1", true)).result?.balance?.amount, 3);
  assert.equal(calls, 3);
  assert.deepEqual(fresh, ["p1", "p1", "p1"]);
  service.dispose();
});

test("LimitService：按配置频率后台查询，禁用项跳过，睡醒不补跑历史周期", async () => {
  const env = environment();
  env.records.set("p1", record("p1", 5));
  env.records.set("off", record("off", 1, false));
  let calls = 0;
  const service = new LimitService({
    ...env.options(),
    execute: async (item) => outcome(item.entry.id, ++calls),
  });
  service.start();
  assert.equal(env.timerCount(), 1);
  await env.fireNext();
  assert.equal(calls, 1);

  env.advance(20);
  await env.fireNext();
  assert.equal(calls, 2, "休眠醒来只执行一次到期查询");
  assert.equal(calls, 2, "禁用配置没有查询");
  service.dispose();
  assert.equal(env.timerCount(), 0);
});

test("LimitService：相同配置的强制/普通请求共享在途执行", async () => {
  const env = environment();
  env.records.set("p1", record("p1"));
  let calls = 0;
  let resolveQuery: ((value: QuotaQueryOutcome) => void) | undefined;
  const fresh: string[] = [];
  const service = new LimitService({
    ...env.options(),
    execute: (item) => {
      calls += 1;
      return new Promise((resolve) => {
        resolveQuery = (value) => resolve(value);
      }).then(() => outcome(item.entry.id, calls));
    },
    onFresh: (event) => fresh.push(event.outcome.queryId),
  });
  const first = service.get("p1", true);
  const second = service.get("p1", true);
  assert.equal(calls, 1);
  resolveQuery?.(outcome("p1", 1));
  assert.equal((await first).result?.balance?.amount, 1);
  assert.equal((await second).result?.balance?.amount, 1);
  assert.deepEqual(fresh, ["p1"]);
  service.dispose();
});

test("LimitService：配置变更淘汰旧在途结果，只保留新结果", async () => {
  const env = environment();
  env.records.set("p1", record("p1"));
  const pending: Array<{ id: string; resolve: (value: QuotaQueryOutcome) => void }> = [];
  const fresh: number[] = [];
  const service = new LimitService({
    ...env.options(),
    execute: (item) =>
      new Promise((resolve) => {
        pending.push({ id: item.entry.id, resolve });
      }),
    onFresh: (event) => fresh.push(event.outcome.result?.balance?.amount ?? -1),
  });

  const old = service.get("p1", true);
  service.invalidate("p1");
  const current = service.get("p1", true);
  assert.equal(pending.length, 2);
  pending[1]?.resolve(outcome("p1", 2));
  assert.equal((await current).result?.balance?.amount, 2);
  pending[0]?.resolve(outcome("p1", 1));
  await old;
  assert.deepEqual(fresh, [2]);
  assert.equal((await service.get("p1")).result?.balance?.amount, 2);
  service.dispose();
});

test("LimitService：dispose 后在途完成不缓存、不通知", async () => {
  const env = environment();
  env.records.set("p1", record("p1"));
  let resolveQuery: ((value: QuotaQueryOutcome) => void) | undefined;
  let fresh = 0;
  const service = new LimitService({
    ...env.options(),
    execute: () =>
      new Promise((resolve) => {
        resolveQuery = resolve;
      }),
    onFresh: () => {
      fresh += 1;
    },
  });
  const pending = service.get("p1", true);
  service.dispose();
  resolveQuery?.(outcome("p1", 1));
  assert.equal((await pending).result?.balance?.amount, 1);
  assert.equal(fresh, 0);
});
