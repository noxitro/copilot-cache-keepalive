import assert from "node:assert/strict";
import { test } from "node:test";
import { TOUCH_PROMPT, createController, ttlOf } from "../extensions/cache-keepalive/controller.mjs";

const T0 = 1.79e12;
const tokenDetails = [["input", 200], ["cache_read", 10], ["cache_write", 250], ["output", 1000]].map(([tokenType, c]) => ({ tokenType, batchSize: 1e6, costPerBatch: c * 1e9 }));

function rig({ enabled = () => true, returns = Array(100).fill(400), touch = {}, typed = false, reply, queue = () => false, source, usage: base = {}, slow = 0, checking = () => {}, known = () => null, summary = () => ({ net: 0 }) } = {}) {
  let now = T0;
  let timer = null;
  let id = 0;
  const entries = [];
  const truncated = [];
  const sent = [];
  const logs = [];
  let aborts = 0;
  const timed = []; // onTimed に渡されたもの
  const pause = () => slow && new Promise((r) => setTimeout(r, slow)); // CLI の返事にかかる時間(ミリ秒)
  let c;
  const emit = (type, data, x = {}) => c.onEvent({ type, data, id: `e${++id}`, timestamp: new Date(now).toISOString(), ...x });
  const usage = (x = {}) =>
    emit("assistant.usage", {
      model: "claude-sonnet-5.5", interactionType: "conversation-agent", inputTokens: 100_000, outputTokens: 200, cacheReadTokens: 99_000, cacheWriteTokens: 1000,
      duration: 0, cacheExpiresAt: new Date(now + 300_000).toISOString(), copilotUsage: { totalNanoAiu: 1.2e9, tokenDetails }, ...base, ...x,
    });
  const session = {
    sessionId: "s",
    async sendAndWait(m) {
      emit("user.message", { content: m.prompt });
      sent.push({ ...m, id: `e${id}` });
      await pause();
      if (reply === "error") throw new Error("boom");
      usage(touch);
      if (reply) {
        // 一言への返事だけで終わらない。中断されなければ、モデルがもう 1 回呼ばれる
        if (reply === "autopilot") emit("session.mode_changed", { newMode: "autopilot" });
        if (reply === "tool") emit("assistant.message", { toolRequests: [{}] });
        else emit("user.message", { content: "続けて", source: "autopilot" });
        await new Promise(setImmediate);
        if (!aborts) usage();
        emit("session.idle", { mode: reply === "tool" ? "interactive" : "autopilot", aborted: aborts > 0 });
        if (reply === "tool") throw new Error("aborted");
        return new Promise(() => {}); // 本物も、autopilot の時の待機では終わらない
      }
      if (typed) {
        emit("user.message", { content: "続けて", source });
        usage();
      }
      emit("session.idle", { mode: "interactive" });
      if (typed === "long") throw new Error("timeout");
    },
    abort: async () => void aborts++,
    rpc: {
      queue: { pendingItems: async () => (await pause(), { items: queue() ? [{}] : [], steeringMessages: [] }) },
      history: { truncate: async (x) => truncated.push(x.eventId) },
      usage: { getMetrics: async () => (checking(), { modelMetrics: { "claude-sonnet-5.5": { cacheExpiresAt: known() && new Date(known()).toISOString() } } }) },
    },
  };
  const gaps = new Map([[300, returns]]);
  const ledger = { add: (x) => entries.push(x), summary };
  c = createController({ session, ledger, enabled, gaps: (t) => gaps.get(t) ?? [], log: (m) => logs.push(m), onTimed: (t, result) => timed.push(result ? { result } : { ...t }), clock: { now: () => now, setTimeout: (f, ms) => (timer = { f, at: now + ms }), clearTimeout: (h) => h === timer && (timer = null) } });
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
  return { c, emit, usage, turn, advance, entries, truncated, sent, logs, timed, get aborts() { return aborts; }, get now() { return now; }, get timer() { return timer; } };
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

  const touch = {};
  const some = rig({ touch }); // 続けて 2 回外れたら、その会話ではもう送らない
  some.turn();
  some.turn();
  for (const read of [17_000, 99_000, 17_000, 17_000, 99_000]) {
    touch.cacheReadTokens = read;
    await some.advance(280);
    some.turn();
  }
  assert.equal(some.sent.length, 4);
});

const off = { enabled: () => false }; // 設定がオフでも動く
const last = (r) => r.timed.at(-1);

test("時間を決めた延長: 1 回外れても続け、続けて 2 回外れたら止める", async () => {
  const touch = { cacheReadTokens: 17_000 };
  const r = rig({ ...off, touch });
  r.turn();
  r.c.extend(30);
  await r.advance(280);
  delete touch.cacheReadTokens;
  await r.advance(3600);
  assert.deepEqual(r.entries.map((x) => x.hit), [false, true, true, true, true, true]);
  assert.deepEqual(r.truncated, r.sent.slice(1).map((x) => x.id)); // 書き直した回を残す。消すと、次に読めない

  const gone = {};
  const later = rig({ ...off, touch: gone }); // 途中の回が外れたら、その回も残す
  later.turn();
  later.c.extend(30);
  await later.advance(280);
  gone.cacheReadTokens = 17_000;
  await later.advance(270);
  delete gone.cacheReadTokens;
  await later.advance(3600);
  assert.deepEqual(later.entries.map((x) => x.hit), [true, false, true, true, true, true]);
  assert.deepEqual(later.truncated, later.sent.slice(2).map((x) => x.id));

  const miss = rig({ ...off, touch: { cacheReadTokens: 17_000 } });
  miss.turn();
  miss.c.extend(30);
  await miss.advance(560); // 2 回目が外れたら、すぐに終える
  assert.match(last(miss).reason, /did not hit/);
  await miss.advance(3600);
  assert.equal(miss.sent.length, 2);
});

test("保温の最中に利用者が打ったら、履歴を消さない", async () => {
  const r = rig({ typed: true });
  r.turn();
  r.turn();
  await r.advance(280);
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].maxToolTurns, undefined); // 上限を付けると、打った依頼も同じ枠に入り、答えないまま終わる
  assert.equal(r.truncated.length, 0);
  assert.equal(r.c.status().userTurns, 3);
});

test("一言の失敗は知らせる。後に続いた依頼が長くて時間切れになっても、失敗とは言わない", async () => {
  const failed = rig({ reply: "error" });
  failed.turn();
  failed.turn();
  await failed.advance(280);
  assert.match(failed.logs.join(), /boom/);
  const long = rig({ typed: "long" });
  long.turn();
  long.turn();
  await long.advance(280);
  assert.equal(long.sent.length, 1);
  assert.deepEqual(long.logs, []);
});

test("一言への返事で終わらず、道具を使い始めたり autopilot の続きが始まったりしたら、中断して履歴から消す", async () => {
  for (const [reply, reason] of [["tool", /went on/], ["autopilot", /autopilot mode/]])
    for (const extend of [false, true]) {
      const r = rig({ ...(extend && off), reply });
      r.turn();
      r.turn();
      if (extend) r.c.extend(30);
      await r.advance(3600);
      assert.equal(r.aborts, 1, reply);
      assert.deepEqual(r.truncated, r.sent.map((x) => x.id)); // 時間を決めた延長の 1 回目でも残さない
      assert.equal(r.entries.length, 1);
      assert.match(r.c.status().status, reason);
      if (extend) assert.deepEqual([last(r).state, r.c.status().status], ["ended", last(r).reason]);
    }
  const waiting = rig({ reply: "tool", queue: () => waiting.sent.length > 0 }); // 中断すると、待っている人の依頼も消える
  waiting.turn();
  waiting.turn();
  await waiting.advance(280);
  assert.deepEqual([waiting.sent.length, waiting.aborts, waiting.truncated.length], [1, 0, 0]);
  assert.equal(waiting.entries[0].cost, 2.4); // 1.2 が 2 回。2 回呼ばれたら、2 回分を記録する
});

test("待機中に plan や autopilot へ切り替えたら送らない。延長も始めない。対話に戻せばできる", async () => {
  for (const newMode of ["plan", "autopilot"]) {
    const reason = new RegExp(`${newMode} mode`);
    const r = rig();
    r.turn();
    r.turn();
    r.emit("session.mode_changed", { newMode });
    await r.advance(600);
    assert.equal(r.sent.length, 0);
    assert.match(r.c.status().status, reason);

    const extended = rig(off);
    extended.turn();
    extended.c.extend(30);
    extended.emit("session.mode_changed", { newMode });
    await extended.advance(280);
    assert.equal(extended.sent.length, 0);
    assert.match(last(extended).reason, reason);

    const again = rig(off);
    again.turn();
    again.emit("session.mode_changed", { newMode });
    again.c.extend(30);
    assert.equal(last(again).state, "ended");
    assert.match(last(again).reason, reason);
    again.emit("session.mode_changed", { newMode: "interactive" });
    again.c.extend(30);
    await again.advance(280);
    assert.equal(again.sent.length, 1);

    const after = rig(off); // 依頼が plan などのまま終わり、席を立つ前に対話へ戻す
    after.turn();
    after.emit("user.message", { content: "依頼" });
    after.usage();
    after.emit("session.idle", { mode: newMode });
    assert.match(after.c.status().status, reason);
    after.emit("session.mode_changed", { newMode: "interactive" });
    after.c.extend(30);
    await after.advance(280);
    assert.equal(after.sent.length, 1);
  }
});

test("送信待ちの依頼があれば送らない", async () => {
  const r = rig({ queue: () => true });
  r.turn();
  r.turn();
  await r.advance(600);
  assert.equal(r.sent.length, 0);
});

test("CLI の本体が期限を延ばしていたら、その期限の前まで送らない", async () => {
  const known = T0 + 3600_000;
  for (const setting of [{}, off]) {
    const r = rig({ ...setting, known: () => known });
    r.turn();
    r.turn();
    if (setting === off) r.c.extend(60);
    await r.advance(3500);
    assert.equal(r.sent.length, 0);
    assert.equal(r.c.status().last.expires, known);
    await r.advance(80);
    assert.equal(r.sent.length, 1);
  }
});

test("戻らない使い方なら送らない", async () => {
  const r = rig({ returns: Array(500).fill(null) });
  r.turn();
  r.turn();
  await r.advance(600);
  assert.equal(r.sent.length, 0);
  assert.match(r.c.status().status, /would-not-pay/);
});

test("保温の最中に打った依頼の後も、次の待機を保温する", async () => {
  const r = rig({ typed: true });
  r.turn();
  r.turn();
  await r.advance(280);
  assert.equal(r.sent.length, 1);
  await r.advance(270);
  assert.equal(r.sent.length, 2);
});

test("裏の作業の知らせで会話が動き出したら、その間は送らない", async () => {
  const r = rig();
  r.turn();
  r.turn();
  await r.advance(200);
  r.emit("assistant.turn_start", {});
  await r.advance(100);
  assert.equal(r.sent.length, 0);
  r.usage();
  r.emit("session.idle", { mode: "interactive" });
  await r.advance(280);
  assert.equal(r.sent.length, 1);
});

// ---- 時間を決めた延長

test("時間を決めた延長: 決めた時刻まで送り、過ぎたら終える", async () => {
  const r = rig(off);
  r.turn(); // 1 回目の依頼の後でも使える
  r.c.extend(30);
  assert.equal(last(r).state, "running");
  assert.equal(last(r).plan.touches, 6);
  await r.advance(29 * 60);
  assert.equal(r.sent.length, 6);
  assert.ok(r.entries.every((x) => x.timed && x.hit));
  await r.advance(3600);
  assert.equal(r.sent.length, 6);
  assert.equal(last(r).reason, "timed: done");
});

test("時間を決めた延長: 最初の一言だけを履歴に残し、直前の応答を書くのを 1 回で済ませる", async () => {
  const r = rig({ ...off, usage: { outputTokens: 4000 }, touch: { inputTokens: 104_061, outputTokens: 5 } });
  const ids = () => r.sent.map((x) => x.id);
  r.turn();
  r.c.extend(60);
  assert.equal(last(r).state, "running"); // 毎回書き直すなら、得にならない長さ
  await r.advance(280);
  assert.deepEqual(r.truncated, []);
  assert.deepEqual([r.c.status().last.prefix, r.c.status().last.tail], [104_066, 5]);
  await r.advance(540);
  assert.deepEqual(r.truncated, ids().slice(1));
  r.emit("user.message", { content: "x", source: "agent-1" }); // 新しい応答が付いたら、もう 1 回だけ残す
  r.usage();
  r.emit("session.idle", { mode: "interactive" });
  await r.advance(560);
  assert.equal(r.sent.length, 5);
  assert.deepEqual(r.truncated, [1, 2, 4].map((i) => ids()[i]));
});

test("時間を決めた延長: 遅れても 2 分までは間に合い、戻ったら収支を知らせて終える", async () => {
  const r = rig(off);
  r.turn();
  r.c.extend(32);
  await r.advance(33.9 * 60);
  assert.ok(r.c.status().last.expires > r.now);
  r.turn();
  assert.equal(last(r).result.touches, 7);
  assert.ok(last(r).result.saved > 0);
  assert.equal(r.entries.at(-1).timed, true);
  assert.equal(r.c.status().timed, null);
  await r.advance(3600); // 戻った後の待機には、続けない
  assert.equal(r.sent.length, 7);
});

test("時間を決めた延長: 得にならない長さなら始めず、得になる長さを返す", async () => {
  const r = rig({ ...off, usage: { inputTokens: 100_000, outputTokens: 6000 } });
  r.turn();
  r.c.extend(90);
  assert.deepEqual([last(r).state, last(r).reason], ["ended", "timed: would-not-pay"]);
  assert.ok(last(r).plan.longest >= 5 && last(r).plan.longest < 90);
  await r.advance(3600);
  assert.equal(r.sent.length, 0);

  const again = rig({ ...off, usage: { inputTokens: 100_000, outputTokens: 6000 } });
  again.turn();
  again.c.extend(last(r).plan.longest); // 返した長さなら始まる
  assert.equal(last(again).state, "running");

  const small = rig({ ...off, usage: { inputTokens: 15_000 } });
  small.turn();
  small.c.extend(30);
  assert.deepEqual([last(small).reason, last(small).plan.longest], ["timed: would-not-pay", 0]);
});

test("時間を決めた延長: 得にならない時も、設定がオンなら普段の保温は続ける", async () => {
  const r = rig({ usage: { outputTokens: 6000 } });
  r.turn();
  r.turn();
  r.c.extend(600);
  assert.equal(last(r).reason, "timed: would-not-pay");
  await r.advance(280);
  assert.equal(r.sent.length, 1);
  assert.equal(r.entries[0].timed, undefined);
});

test("時間を決めた延長: 寿命の内なら送らない。キャッシュが無い時は始めない", async () => {
  const r = rig(off);
  r.c.extend(30);
  assert.equal(last(r).reason, "timed: no-turn");
  r.turn();
  r.c.extend(3);
  assert.equal(last(r).reason, "timed: not-needed");
  await r.advance(299);
  assert.equal(r.c.extendable(), false);
  r.c.extend(30);
  assert.match(last(r).reason, /expired/);
  await r.advance(3600);
  assert.equal(r.sent.length, 0);

  const unknown = rig({ ...off, usage: { cacheExpiresAt: undefined } });
  unknown.turn();
  unknown.c.extend(30);
  assert.match(last(unknown).reason, /unknown for this model/);
});

test("時間を決めた延長: 依頼の実行中に押したら、終わってから始める。積んであった依頼では終わらない", async () => {
  const r = rig(off);
  r.emit("user.message", { content: "依頼" });
  r.c.extend(30);
  assert.equal(last(r).state, "pending");
  assert.equal(r.c.extendable(), true);
  await r.advance(600);
  r.usage();
  r.emit("user.message", { content: "積んでおいた依頼" });
  r.usage();
  r.emit("session.idle", { mode: "interactive" });
  assert.equal(last(r).state, "running");
  assert.equal(last(r).plan.touches, 4); // 押した時から 30 分。残りは 20 分
  await r.advance(3600);
  assert.equal(r.sent.length, 4);

  const over = rig(off); // 決めた時刻より後に終わったら、始めない
  over.emit("user.message", { content: "依頼" });
  over.c.extend(10);
  await over.advance(700);
  over.usage();
  over.emit("session.idle", { mode: "interactive" });
  assert.equal(last(over).reason, "timed: done");
  await over.advance(3600);
  assert.equal(over.sent.length, 0);
});

test("時間を決めた延長: 押してから最後の依頼を送っても続ける。1 回でも延ばした後の依頼では終える", async () => {
  const r = rig(off);
  r.turn();
  r.c.extend(30);
  await r.advance(200);
  r.turn();
  assert.equal(r.c.status().timed.state, "running");
  assert.equal(r.timed.length, 1); // 続きに戻るだけなら、知らせない
  await r.advance(3600);
  assert.equal(r.sent.length, 6);

  const wake = rig(off); // 延ばした後に裏の作業の知らせで動き、その直後に人が戻った
  wake.turn();
  wake.c.extend(60);
  await wake.advance(280);
  wake.emit("user.message", { content: "x", source: "agent-1" });
  wake.usage();
  wake.emit("session.idle", { mode: "interactive" });
  wake.turn();
  assert.equal(wake.c.status().timed, null);

  const typed = rig({ ...off, typed: true }); // 1 回目を送っている間に戻った
  typed.turn();
  typed.c.extend(30);
  await typed.advance(3600);
  assert.equal(typed.sent.length, 1);
});

test("時間を決めた延長: 普段の保温の判定中に始めても、一言は 1 回だけ送る", async () => {
  let press = () => {};
  const r = rig({ slow: 20, checking: () => press() });
  r.turn();
  r.turn();
  press = () => {
    press = () => {};
    r.c.extend(30);
  };
  await r.advance(275);
  await new Promise((done) => setTimeout(done, 150));
  assert.equal(r.sent.length, 1);
  assert.deepEqual(r.entries.map((x) => x.timed), [true]);
});

test("時間を決めた延長: 判定の最中に取りやめたら送らない。設定がオンなら、普段の判定に任せる", async () => {
  for (const at of ["checking", "queue"])
    for (const setting of [off, { returns: Array(500).fill(null) }]) {
      let press = () => {};
      const r = rig({ ...setting, [at]: () => press() });
      r.turn();
      r.turn();
      r.c.extend(30);
      press = () => {
        press = () => {};
        r.c.extend(0);
      };
      await r.advance(600);
      assert.equal(last(r).reason, "timed: cancelled");
      assert.equal(r.sent.length, 0, at);
      assert.match(r.c.status().status, setting === off ? /^off$/ : /would-not-pay/);
    }
});

test("時間を決めた延長で使った分は、普段の保温の損失の上限に入れない", async () => {
  for (const [net, sent] of [[0, 1], [-6, 0]]) {
    const r = rig({ summary: (_, { timed = true } = {}) => ({ net: timed ? -100 : net }) });
    r.turn();
    r.turn();
    await r.advance(280);
    assert.equal(r.sent.length, sent);
  }
});

test("時間を決めた延長と普段の保温が 1 つの待機に混ざったら、普段の保温の節約も残す", async () => {
  const r = rig();
  r.turn();
  r.turn();
  await r.advance(280);
  r.c.extend(10);
  await r.advance(600);
  r.turn();
  const back = r.entries.at(-1);
  const own = r.entries.filter((x) => x.ev === "touch" && x.timed);
  assert.ok(own.length > 0 && own.length < back.touches);
  assert.ok(Math.abs(back.rest - (back.saved - own.reduce((sum, x) => sum + x.cost, 0))) < 1e-9);

  const only = rig(off);
  only.turn();
  only.c.extend(10);
  await only.advance(500);
  only.turn();
  assert.ok(only.entries.at(-1).saved > 0);
  assert.equal(only.entries.at(-1).rest, undefined);
});

test("時間を決めた延長: 裏の作業の知らせや予約した依頼で動いた後も、決めた時刻まで続ける", async () => {
  const from = (source) => (r) => r.emit("user.message", { content: "x", source });
  for (const wake of [(r) => r.emit("assistant.turn_start", {}), from("agent-1"), from("schedule-1"), from("automation-x")]) {
    const r = rig(off);
    r.turn();
    r.c.extend(30);
    await r.advance(600);
    assert.equal(r.sent.length, 2);
    wake(r);
    r.usage();
    r.emit("session.idle", { mode: "interactive" });
    assert.equal(r.c.status().timed.state, "running");
    await r.advance(3600);
    assert.equal(r.sent.length, 2 + 4);
  }
});

test("時間を決めた延長: 取りやめ、押し直し、モデルの変更、スリープ", async () => {
  const cancel = rig(off);
  cancel.turn();
  cancel.c.extend(60);
  await cancel.advance(280);
  cancel.c.extend(0);
  assert.equal(last(cancel).reason, "timed: cancelled");
  assert.deepEqual([cancel.c.status().timed, cancel.timer], [null, null]);
  await cancel.advance(3600);
  assert.equal(cancel.sent.length, 1);

  const again = rig(off);
  again.turn();
  again.c.extend(60);
  again.c.extend(10);
  await again.advance(3600);
  assert.equal(again.sent.length, 2);

  const model = rig(off);
  model.turn();
  model.c.extend(30);
  model.emit("session.model_change", {});
  await model.advance(3600);
  assert.equal(model.sent.length, 0);
  assert.match(last(model).reason, /model_change/);

  const slept = rig(off);
  slept.turn();
  slept.c.extend(60);
  await slept.advance(271, 1_800_000);
  assert.equal(slept.sent.length, 0);
  assert.match(last(slept).reason, /expired/);

  const plan = rig(off);
  plan.emit("user.message", { content: "依頼" });
  plan.c.extend(30);
  plan.usage();
  plan.emit("session.idle", { mode: "plan" });
  assert.match(last(plan).reason, /plan mode/);
});
