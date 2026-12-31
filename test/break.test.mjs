import assert from "node:assert/strict";
import { test } from "node:test";
import { budget, measure, plan, priceOfModel } from "../bench/break.mjs";

const price = { read: 10, write: 250, output: 1000 };
const claude = { price, ttl: 300, tokens: 100_000 };
const gpt = { ...claude, ttl: 1800 };

test("予定どおりに戻った時に送る回数", () => {
  assert.deepEqual([30, 60].map((minutes) => plan({ ...claude, minutes }).sent), [6, 13]);
  assert.deepEqual([20, 30, 60].map((minutes) => plan({ ...gpt, minutes }).sent), [0, 1, 2]);
});

test("始められる最長の時間までなら、何もしないより安い", () => {
  const { longest, cold, total } = plan({ ...claude, minutes: 60 });
  assert.ok(longest >= 60 && total < cold);
  assert.ok(plan({ ...claude, minutes: longest }).total < cold);
});

test("単価: 長い文脈の段と割引を反映し、書き込みの単価が無ければ入力の単価を使う", () => {
  const tokenPrices = { inputPrice: 10, cacheReadPrice: 1, cacheWritePrice: 12.5, outputPrice: 50, batchSize: 1e6, maxPromptTokens: 100_000, longContext: { inputPrice: 50, cacheReadPrice: 5, cacheWritePrice: 62.5, outputPrice: 250 } };
  assert.equal(priceOfModel({ tokenPrices }, 100_000).write, 12.5);
  assert.equal(priceOfModel({ tokenPrices }, 100_001).write, 62.5);
  assert.deepEqual(priceOfModel({ tokenPrices: { inputPrice: 100, cacheReadPrice: 5, cacheWritePrice: 0, outputPrice: 500 }, promo: { discountPercent: 50 } }), { read: 2.5, write: 50, output: 250 });
  assert.equal(priceOfModel({}), null);
});

/** 提供元のキャッシュ(寿命 ttl 秒、読めば延びる)と CLI のイベントをまねる。時刻は手で進める。 */
function rig({ ttl, costScale = 1 }) {
  let now = 1.79e12;
  const timers = new Set();
  const clock = { now: () => now, setTimeout: (f, ms) => { const t = { f, at: now + ms }; timers.add(t); return t; }, clearTimeout: (t) => timers.delete(t), pause: async () => {} };
  const tokenDetails = [["input", 200], ["cache_read", price.read], ["cache_write", price.write], ["output", price.output]].map(([tokenType, c]) => ({ tokenType, batchSize: 1e6, costPerBatch: c * 1e9 }));
  let ids = 0;
  const create = async () => {
    let handler;
    let size = 17_000; // 道具とシステムの分
    let cached = 0;
    let expires = 0;
    const emit = (type, data) => handler({ type, data, id: `e${++ids}`, timestamp: new Date(now).toISOString() });
    return {
      sessionId: "s",
      on: (f) => (handler = f),
      async sendAndWait({ prompt }) {
        emit("user.message", { content: prompt });
        size += Math.ceil(prompt.length / 4);
        const read = expires > now ? cached : 0;
        const write = size - read;
        cached = size;
        expires = now + ttl * 1000;
        emit("assistant.usage", { model: "m", interactionType: "conversation-agent", inputTokens: size, outputTokens: 0, cacheReadTokens: read, cacheWriteTokens: write, duration: 0, cacheExpiresAt: new Date(expires).toISOString(), copilotUsage: { totalNanoAiu: ((read * price.read + write * price.write) / 1e6) * 1e9 * costScale, tokenDetails } });
        now += 1000; // 応答にかかる時間
        emit("session.idle", { mode: "interactive" });
      },
      rpc: { queue: { pendingItems: async () => ({ items: [], steeringMessages: [] }) }, history: { truncate: async () => {} }, usage: { getMetrics: async () => ({}) } },
    };
  };
  // 2 つの会話が同じ長さだけ待つ。両方がそろったら、間のタイマーを順に動かして時刻を進める
  let waiting = [];
  const sleep = (ms) =>
    new Promise((done) => {
      waiting.push(done);
      if (waiting.length < 2) return;
      const wake = waiting;
      waiting = [];
      void (async () => {
        const end = now + ms;
        for (;;) {
          const next = [...timers].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
          if (!next) break;
          timers.delete(next);
          now = next.at;
          next.f();
          await new Promise((r) => setTimeout(r, 2));
        }
        now = end;
        for (const f of wake) f();
      })();
    });
  return { create, sleep, clock };
}

for (const [name, x] of [["Claude", claude], ["GPT", gpt]])
  test(`${name}: 30 分と 60 分を続けて測る`, async () => {
    const minutes = [30, 60];
    const r = await measure({ ...x, ...rig(x), model: "m", minutes, limit: Infinity });
    for (const row of r.rows) {
      const p = plan({ ...x, minutes: row.minutes });
      assert.equal(row.none.touches, 0);
      assert.equal(row.none.back.read, 0); // 何もしなければ冷えている
      assert.equal(row.kept.touches, p.sent);
      assert.equal(row.kept.hits, p.sent);
      assert.ok(row.kept.back.write < 100); // 延ばした方は温かいまま
      assert.ok(Math.abs(row.kept.total - p.total) < 0.25 * p.total, `${row.kept.total} / ${p.total}`); // 見積もりと合う
      assert.ok(row.none.total > p.cold);
    }
    const need = budget({ ...x, minutes });
    assert.ok(r.spent > need * 0.7 && r.spent < need * 1.5, `${r.spent} / ${need}`);
  });

test("上限に達したら止める", async () => {
  await assert.rejects(measure({ ...claude, ...rig({ ttl: 300, costScale: 10 }), model: "m", minutes: [30], limit: budget({ ...claude, minutes: [30] }) }), /上限/);
});
