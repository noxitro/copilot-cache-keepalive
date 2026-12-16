import assert from "node:assert/strict";
import { test } from "node:test";
import { TOUCH_PROMPT, createController, ttlOf } from "../extensions/cache-keepalive/controller.mjs";

const T0 = 1.79e12;
const tokenDetails = [["input", 200], ["cache_read", 10], ["cache_write", 250], ["output", 1000]].map(([tokenType, c]) => ({ tokenType, batchSize: 1e6, costPerBatch: c * 1e9 }));

function rig({ enabled = () => true, returns = Array(100).fill(400), touch = {}, typed = false, queue = false } = {}) {
  let now = T0;
  let timer = null;
  let id = 0;
  const entries = [];
  const truncated = [];
  const sent = [];
  let c;
  const emit = (type, data, x = {}) => c.onEvent({ type, data, id: `e${++id}`, timestamp: new Date(now).toISOString(), ...x });
  const usage = (x = {}) =>
    emit("assistant.usage", {
      model: "claude-sonnet-5.5", interactionType: "conversation-agent", inputTokens: 100_000, outputTokens: 200, cacheReadTokens: 99_000, cacheWriteTokens: 1000,
      duration: 0, cacheExpiresAt: new Date(now + 300_000).toISOString(), copilotUsage: { totalNanoAiu: 1.2e9, tokenDetails }, ...x,
    });
  const session = {
    sessionId: "s",
    async sendAndWait(m) {
      sent.push(m);
      emit("user.message", { content: m.prompt });
      usage(touch);
      if (typed) emit("user.message", { content: "続けて" });
      emit("session.idle", { mode: "interactive" });
    },
    rpc: {
      queue: { pendingItems: async () => ({ items: queue ? [{}] : [], steeringMessages: [] }) },
      history: { truncate: async (x) => truncated.push(x.eventId) },
      usage: { getMetrics: async () => ({ modelMetrics: {} }) },
    },
  };
  const gaps = new Map([[300, returns]]);
  const ledger = { add: (x) => entries.push(x), summary: () => ({ net: 0 }) };
  c = createController({ session, ledger, enabled, gaps: (t) => gaps.get(t) ?? [], clock: { now: () => now, setTimeout: (f, ms) => (timer = { f, at: now + ms }), clearTimeout: (h) => h === timer && (timer = null) } });
  const turn = () => {
    emit("user.message", { content: "依頼" });
    usage();
    emit("session.idle", { mode: "interactive" });
  };
  const advance = async (sec, late = 0) => {
    const end = now + sec * 1000;
    while (timer && timer.at <= end) {
      const t = timer;
      timer = null;
      now = t.at + late;
      t.f();
      await new Promise((r) => setTimeout(r, 5));
    }
    now = end;
  };
  return { c, emit, usage, turn, advance, entries, truncated, sent, get timer() { return timer; } };
}

test("寿命は既知の値に近い時だけ認める", () => {
  assert.equal(ttlOf({ cacheExpiresAt: new Date(T0 + 298_000).toISOString(), duration: 2000 }, T0), 300);
  assert.equal(ttlOf({ cacheExpiresAt: new Date(T0 + 700_000).toISOString(), duration: 0 }, T0), null);
  assert.equal(ttlOf({}, T0), null);
});

test("待機中に送り、履歴から消し、戻った時に節約を記録する", async () => {
  const r = rig();
  r.turn();
  r.turn();
  await r.advance(280);
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].prompt, TOUCH_PROMPT);
  assert.equal(r.truncated.length, 1);
  assert.equal(r.entries[0].hit, true);
  await r.advance(150);
  r.turn();
  const ret = r.entries.find((x) => x.ev === "return");
  assert.ok(ret.saved > 0);
  assert.equal(r.c.status().userTurns, 3); // 保温は依頼に数えない
});

test("期限内に戻れば何も送らない", async () => {
  const r = rig();
  r.turn();
  r.turn();
  await r.advance(200);
  r.turn();
  await r.advance(200);
  assert.equal(r.sent.length, 0);
});

test("1 回目の依頼の後、autopilot、サブエージェント、無効の時は送らない", async () => {
  const one = rig();
  one.turn();
  await one.advance(600);
  assert.equal(one.sent.length, 0);

  const auto = rig();
  auto.turn();
  auto.emit("user.message", { content: "x" });
  auto.usage();
  auto.emit("session.idle", { mode: "autopilot" });
  await auto.advance(600);
  assert.equal(auto.sent.length, 0);

  const off = rig({ enabled: () => false });
  off.turn();
  off.turn();
  await off.advance(600);
  assert.equal(off.sent.length, 0);
});

test("モデルの変更や圧縮の後は送らない", async () => {
  for (const type of ["session.model_change", "session.compaction_complete"]) {
    const r = rig();
    r.turn();
    r.turn();
    r.emit(type, {});
    await r.advance(600);
    assert.equal(r.sent.length, 0, type);
  }
});

test("スリープなどで期限を過ぎていたら送らない", async () => {
  const r = rig();
  r.turn();
  r.turn();
  await r.advance(271, 3_600_000);
  assert.equal(r.sent.length, 0);
  assert.match(r.c.status().status, /too late/);
});

test("キャッシュに当たらなければ、その待機ではもう送らない", async () => {
  const r = rig({ touch: { cacheReadTokens: 17_000, cacheWriteTokens: 83_000 } });
  r.turn();
  r.turn();
  await r.advance(3000);
  assert.equal(r.sent.length, 1);
  assert.equal(r.entries[0].hit, false);
});

test("保温の最中に利用者が打ったら、履歴を消さない", async () => {
  const r = rig({ typed: true });
  r.turn();
  r.turn();
  await r.advance(280);
  assert.equal(r.sent.length, 1);
  assert.equal(r.truncated.length, 0);
  assert.equal(r.c.status().userTurns, 3);
});

test("送信待ちの依頼があれば送らない", async () => {
  const r = rig({ queue: true });
  r.turn();
  r.turn();
  await r.advance(600);
  assert.equal(r.sent.length, 0);
});

test("戻らない使い方なら送らない", async () => {
  const r = rig({ returns: Array(500).fill(null) });
  r.turn();
  r.turn();
  await r.advance(600);
  assert.equal(r.sent.length, 0);
  assert.match(r.c.status().status, /would-not-pay/);
});
