import assert from "node:assert/strict";
import { test } from "node:test";
import { TOUCH_PROMPT, createController, ttlOf } from "../extensions/cache-keepalive/controller.mjs";

const T0 = 1.79e12;
const tokenDetails = [["input", 200], ["cache_read", 10], ["cache_write", 250], ["output", 1000]].map(([tokenType, c]) => ({ tokenType, batchSize: 1e6, costPerBatch: c * 1e9 }));

// 時計は作り物なので、待つのも時間ではなく段数で決める。混んだ PC でも結果が変わらない
const rounds = async (n) => {
  for (let i = 0; i < n; i++) await new Promise(setImmediate);
};

function rig({ enabled = () => true, returns = Array(100).fill(400), touch = {}, typed = () => false, behind = () => false, after = () => false, reply, stuck = false, old = false, refused = 0, long = false, early = () => {}, told = "", during = () => {}, queue = () => false, started = () => false, source, usage: base = {}, slow = 0, breath = 1, checking = () => {}, known = () => null, summary = () => ({ net: 0 }) } = {}) {
  let now = T0;
  let timer = null;
  let id = 0;
  const entries = [];
  const truncated = [];
  const sent = [];
  const logs = [];
  const nudges = []; // Stop フックの続きの依頼の ID
  let next = null; // Stop フックの続き。coming は、何回か見ると列に載る。running は始まった後
  let looked = 0; // 続きの依頼を探した回数
  let aborts = 0;
  let withdrawn = 0;
  let working = false; // 依頼の実行中
  const faults = []; // CLI に頼んではいけないこと。controller は CLI の失敗を飲み込むので、advance の終わりに確かめる
  const must = (ok, why) => ok || faults.push(why);
  const interrupt = async () => {
    if (stuck) throw new Error("stuck");
    aborts++;
  };
  const nudge = () => {
    next = "running";
    emit("user.message", { content: "検査して" });
    nudges.push(`e${id}`);
  };
  const timed = []; // onTimed に渡されたもの
  const pause = () => rounds(slow); // CLI の返事にかかる段数
  let c;
  const emit = (type, data, x = {}) => {
    if (type === "user.message") working = true;
    if (type === "session.idle") working = false;
    c.onEvent({ type, data, id: `e${++id}`, timestamp: new Date(now).toISOString(), ...x });
  };
  const usage = (x = {}) =>
    emit("assistant.usage", {
      model: "claude-sonnet-5.5", interactionType: "conversation-agent", inputTokens: 100_000, outputTokens: 200, cacheReadTokens: 99_000, cacheWriteTokens: 1000,
      duration: 0, cacheExpiresAt: new Date(now + 300_000).toISOString(), copilotUsage: { totalNanoAiu: 1.2e9, tokenDetails }, ...base, ...x,
    });
  const session = {
    sessionId: "s",
    async sendAndWait(m) {
      early(); // 一言が届く前に、CLI で起きたこと
      if (reply === "lost") {
        sent.push(m);
        throw new Error("lost"); // 一言が会話に届かなかった
      }
      emit("user.message", { content: m.prompt, transformedContent: `<current_datetime>x</current_datetime>\n\n${told}${m.prompt}` });
      sent.push({ ...m, id: `e${id}` });
      during(emit);
      await pause();
      const human = () => {
        if (/^notice/.test(source)) {
          emit("system.notification", { kind: { type: "shell_detached_completed" } }); // 切り離したシェルが終わった
          if (source === "notice") emit("assistant.message", { toolRequests: [{}] }); // CLI が、出力を読む道具を付ける
          return usage();
        }
        emit("user.message", { content: "続けて", source });
        usage();
        emit("assistant.message", { toolRequests: [{}] }); // 人の依頼は、道具を使ってよい
      };
      // 本物は、作業が終わる数ミリ秒前に、失敗だけを先に返すことがある。その間に届いた依頼は、続けて動く
      const fail = (message) => {
        void rounds(3).then(() => {
          if (behind()) human();
          emit("session.idle", { mode: "interactive" });
        });
        throw new Error(message);
      };
      if (reply === "error") fail("boom");
      emit("hook.end", { hookType: "userPromptSubmitted", success: true, output: { decision: "block", reason: "x" } }); // ほかの種類のフックは関係ない
      usage(touch);
      emit("assistant.message", { toolRequests: reply === "tool" ? [{}] : [] });
      if (reply) {
        // 一言への返事だけで終わらない。中断されなければ、モデルがもう 1 回呼ばれる
        const before = aborts + withdrawn;
        if (reply === "switch") {
          if (typed()) human();
          emit("session.mode_changed", { newMode: "autopilot" });
          emit("session.idle", { mode: "autopilot" });
          return new Promise(() => {}); // 本物も、autopilot の時の待機では終わらない
        }
        if (reply === "autopilot") {
          emit("session.mode_changed", { newMode: "autopilot" });
          emit("user.message", { content: "", source: "autopilot" });
        } else if (/^hook/.test(reply)) {
          [next, looked] = ["coming", 0];
          emit("hook.end", { hookType: "agentStop", success: true, output: { decision: "block", reason: "検査して" } });
          if (typed()) human(); // 割り込みは、フックの続きより先に届く
          await new Promise(setImmediate); // 本物は 20〜45 ミリ秒後。その前に取り下げれば、続きは記録されない
          if (aborts + withdrawn === before) nudge();
        }
        await new Promise(setImmediate);
        if (next === "removed") fail("aborted"); // 列から外れた
        next = null;
        const aborted = aborts + withdrawn > before;
        if (!aborted) usage();
        if (/^hook/.test(reply) && !aborted) {
          emit("hook.end", { hookType: "agentStop", success: true }); // 続きが済んだら、フックも止めない
          await new Promise(setImmediate);
        }
        emit("session.idle", { mode: reply === "autopilot" ? "autopilot" : "interactive", aborted });
        if (reply === "autopilot") return new Promise(() => {});
        if (aborted) throw new Error("aborted");
        return;
      }
      if (typed()) human();
      if (long) throw new Error("timeout"); // 人の依頼が、まだ続いている
      emit("session.idle", { mode: "interactive" });
      if (after()) void rounds(3).then(human); // 終わる瞬間に届いた依頼は、始まるまで、待っている依頼の一覧に出ないことがある
    },
    abort: async () => {
      must(old, "abort で、待っている依頼も消えた");
      await interrupt();
    },
    rpc: {
      interruptMainTurn: old ? undefined : async ({ flushQueued }) => {
        must(flushQueued, "同時に届いた依頼が消えた");
        await interrupt();
      },
      queue: {
        pendingItems: async () => {
          await pause();
          const items = queue() ? [{ displayText: "続けて", messageId: "human" }] : [];
          if (next === "coming") looked++;
          if (reply === "hook" && next === "coming" && looked > 3) items.push({ displayText: "検査して", messageId: "x" });
          const q = { items, steeringMessages: [], ...((next === "running" || started()) && { withdrawableTurnMessageId: "x" }) };
          if (reply === "hook-last" && next === "coming" && looked === 30) nudge(); // 続きの依頼が、最後に見た返事と入れ違いに届く
          return q;
        },
        withdrawMessage: old ? undefined : async (x) => {
          assert.deepEqual(x, { messageId: "x", expectedPrompt: "検査して" });
          if (stuck) throw new Error("stuck");
          if (refused-- > 0 || queue() || started()) return { removed: false, interrupted: false }; // 人の依頼が後ろで待っている時など
          withdrawn++;
          const interrupted = next === "running";
          next = interrupted ? null : "removed";
          return { removed: true, interrupted };
        },
      },
      history: {
        truncate: async (x) => {
          must(!working, "依頼の実行中に消した。済むまで待たされ、その間に始まった依頼まで消える");
          truncated.push(x.eventId);
        },
      },
      usage: { getMetrics: async () => (checking(), { modelMetrics: { "claude-sonnet-5.5": { cacheExpiresAt: known() && new Date(known()).toISOString() } } }) },
    },
  };
  const gaps = new Map([[300, returns]]);
  const ledger = { add: (x) => entries.push(x), summary };
  c = createController({ session, ledger, enabled, gaps: (t) => gaps.get(t) ?? [], log: (m) => logs.push(m), onTimed: (t, result) => timed.push(result ? { result } : { ...t }), clock: { now: () => now, setTimeout: (f, ms) => (timer = { f, at: now + ms }), clearTimeout: (h) => h === timer && (timer = null), pause: () => rounds(breath) } });
  const turn = () => {
    emit("user.message", { content: "依頼" });
    usage();
    emit("session.idle", { mode: "interactive" });
  };
  const advance = async (sec, late = 0) => {
    const end = now + sec * 1000;
    for (let fired = 0; timer && timer.at <= end; fired++) {
      assert.ok(fired < 200, "判定が止まらない");
      const t = timer;
      timer = null;
      now = t.at + late;
      t.f();
      await rounds(20);
    }
    assert.deepEqual(faults, []);
    now = end;
  };
  return { c, emit, usage, turn, advance, entries, truncated, sent, nudges, logs, timed, get aborts() { return aborts; }, get withdrawn() { return withdrawn; }, get now() { return now; }, get timer() { return timer; } };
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

test("一言の返事を待つ間にモデルを変えたら、その待機ではもう送らない", async () => {
  for (const extend of [false, true]) {
    const r = rig({ ...(extend && off), slow: 15 });
    r.turn();
    r.turn();
    if (extend) r.c.extend(60);
    await r.advance(280);
    assert.deepEqual([r.sent.length, r.entries.length], [1, 0]);
    r.emit("session.model_change", {});
    await rounds(100);
    assert.deepEqual([r.entries.length, r.truncated.length], [1, 0]); // 送った分は記録する。一言を消すと、変えたモデルも元に戻る
    await r.advance(3600);
    assert.equal(r.sent.length, 1);
    assert.match(r.c.status().status, /model_change/);
    if (extend) assert.deepEqual([last(r).state, last(r).reason], ["ended", "not warming: model_change"]);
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

test("キャッシュに当たらなければ、その待機ではもう送らない。書き直した分を次に読めるように、一言は残す", async () => {
  const touch = { cacheReadTokens: 17_000, cacheWriteTokens: 83_000, inputTokens: 100_300, outputTokens: 5 };
  const r = rig({ touch });
  r.turn();
  r.turn();
  await r.advance(3380);
  assert.deepEqual([r.sent.length, r.truncated.length], [1, 0]);
  assert.deepEqual([r.entries[0].hit, r.c.status().last.prefix, r.c.status().last.tail], [false, 100_305, 5]); // 残した一言の分まで伸びている
  const again = rig({ touch });
  again.turn();
  again.turn();
  await again.advance(380); // 初めの期限は過ぎた。書き直した所から、延長を始められる
  delete touch.cacheReadTokens;
  again.c.extend(30);
  await again.advance(200);
  assert.deepEqual([again.sent.length, again.truncated.length], [2, 1]); // 直前の応答は、残した一言までに入っている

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
  const r = rig({ typed: () => true });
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
  const lost = rig({ reply: "lost" }); // 届かなかった一言の終わりは、来ない
  lost.turn();
  lost.turn();
  await lost.advance(280);
  assert.match(lost.c.status().status, /no usage/);
  lost.turn();
  await lost.advance(280);
  assert.deepEqual([lost.sent.length, lost.truncated.length], [2, 0]);
  const long = rig({ typed: () => true, long: true });
  long.turn();
  long.turn();
  await long.advance(280);
  assert.equal(long.sent.length, 1);
  assert.deepEqual(long.logs, []);
  assert.equal(long.timer, null);
  long.emit("session.idle", { mode: "interactive" }); // 人の依頼が済んだら、また待機になる
  assert.ok(long.timer);
});

test("一言への返事で終わらず、道具を使い始めたり autopilot の続きが始まったりしたら、中断する", async () => {
  for (const [reply, reason] of [["tool", /went on/], ["autopilot", /autopilot mode/]])
    for (const extend of [false, true]) {
      const r = rig({ ...(extend && off), reply });
      r.turn();
      r.turn();
      if (extend) r.c.extend(30);
      await r.advance(3600);
      assert.equal(r.aborts, 1, reply);
      assert.deepEqual(r.truncated, reply === "tool" ? r.sent.map((x) => x.id) : []); // 時間を決めた延長の 1 回目でも残さない。autopilot は、切り替えた記録まで消えるので残す
      assert.equal(r.entries.length, 1);
      assert.match(r.c.status().status, reason);
      if (extend) assert.deepEqual([last(r).state, r.c.status().status], ["ended", last(r).reason]);
    }
  // 初めの期限を過ぎてから、もう一度頼む。中断した一言でも、当たっていれば期限は延びている。外れていれば、書き直した分は一言と一緒に消したので、もう読めない
  for (const [touch, state] of [[{}, "running"], [{ cacheReadTokens: 17_000 }, "ended"]]) {
    const again = rig({ ...off, reply: "tool", touch });
    again.turn();
    again.c.extend(30);
    await again.advance(400);
    again.c.extend(30);
    assert.equal(last(again).state, state);
  }
  const waiting = rig({ reply: "tool", queue: () => waiting.sent.length > 0 }); // 中断すると、待っている人の依頼も消える
  waiting.turn();
  waiting.turn();
  await waiting.advance(280);
  assert.deepEqual([waiting.sent.length, waiting.aborts, waiting.truncated.length], [1, 0, 0]);
  assert.equal(waiting.entries[0].cost, 2.4); // 1.2 が 2 回。2 回呼ばれたら、2 回分を記録する
});

test("止めて終えた待機は、画面を開いても、延長を断っても再開しない。延長を始めたら続ける", async () => {
  for (const [setting, reason] of [[{ reply: "tool" }, /went on/], [{ reply: "error" }, /no usage/], [{ touch: { cacheReadTokens: 17_000 } }, /did not hit/]]) {
    const r = rig(setting); // error は、返事が届く前に Esc で止めた時も同じ
    r.turn();
    r.turn();
    await r.advance(280);
    const ended = () => assert.deepEqual([r.sent.length, r.timer, reason.test(r.c.status().status)], [1, null, true]);
    ended();
    r.c.refresh(); // 設定画面を開いた時
    ended();
    r.c.extend(600); // 得にならず、断った
    assert.equal(last(r).reason, "timed: would-not-pay");
    ended();
    r.c.extend(30);
    await r.advance(300);
    assert.equal(r.sent.length, 2);
  }
});

test("Stop フックが作業を続けさせても、続きだけを取り下げて、保温は続ける", async () => {
  const auto = rig({ reply: "hook" });
  auto.turn();
  auto.turn();
  await auto.advance(600);
  assert.deepEqual([auto.sent.length, auto.withdrawn, auto.nudges.length, auto.aborts], [2, 2, 0, 0]);
  assert.deepEqual(auto.truncated, auto.sent.map((x) => x.id));
  assert.deepEqual(auto.entries.map((x) => x.cost), [1.2, 1.2]);

  // hook は列に載った所、ほかは続きの依頼が届いた後に見つかる
  for (const [reply, nudges, refused] of [["hook", 0], ["hook", 0, 1], ["hook-first", 6], ["hook-last", 6]]) {
    const r = rig({ ...off, reply, refused });
    r.turn();
    r.c.extend(30);
    await r.advance(3600);
    assert.deepEqual([r.sent.length, r.withdrawn, r.nudges.length, r.aborts, r.logs], [6, 6, nudges, 0, []]);
    assert.deepEqual(r.truncated, r.sent.slice(1).map((x) => x.id)); // 最初の一言と返事は残す
    assert.equal(last(r).reason, "timed: done");
  }
});

test("一言の作業が終わる前に届いた人の依頼を、履歴から消さない", async () => {
  for (const reply of ["hook", "error"])
    for (const behind of [false, true]) {
      const r = rig({ reply, behind: () => behind });
      r.turn();
      r.turn();
      await r.advance(280);
      assert.deepEqual([r.sent.length, r.truncated.length], [1, behind ? 0 : 1]);
      assert.deepEqual(r.logs, reply === "error" ? ["warm-up failed: boom"] : []);
      assert.equal(Boolean(r.timer), behind || reply === "hook"); // 人の依頼が済んだら、また待機になる
    }
});

test("一言の作業が終わる瞬間に届いた人の依頼を、履歴から消さない", async () => {
  const r = rig({ after: () => r.sent.length === 1, breath: 10 });
  r.turn();
  r.turn();
  await r.advance(280);
  assert.deepEqual([r.sent.length, r.entries.length, r.truncated.length], [1, 2, 0]); // 一言と、戻った時の収支
  r.emit("session.idle", { mode: "interactive" });
  await r.advance(280); // 依頼がすぐに済んでも、次の判定を忘れない
  assert.equal(r.sent.length, 2);
});

test("裏の作業の完了の知らせが、一言の返事に続いて届いても、止めも消しもしない。延長は続ける", async () => {
  for (const arrive of [{ typed: () => true }, { typed: () => true, source: "notice-text" }, { reply: "hook", behind: () => true }]) {
    const r = rig({ ...off, source: "notice", ...arrive });
    r.turn();
    r.c.extend(60);
    await r.advance(280);
    assert.deepEqual([r.sent.length, r.aborts, r.truncated, r.logs], [1, 0, [], []]);
    assert.equal(r.entries.filter((x) => x.ev === "touch").length, 1);
    assert.equal(r.c.status().timed.state, "running");
    await r.advance(270);
    assert.equal(r.sent.length, 2);
  }
});

test("作業だけを止める手段や、続きを取り下げる手段が無い古い版でも、頼まれていない作業は 1 回で終わる", async () => {
  for (const [reply, aborts, log] of [["tool", 1, /^$/], ["hook", 0, /could not withdraw/]]) {
    const r = rig({ ...off, reply, old: true });
    r.turn();
    r.c.extend(60);
    await r.advance(3600);
    assert.deepEqual([r.sent.length, r.aborts], [1, aborts]);
    assert.deepEqual(r.truncated, r.sent.map((x) => x.id));
    assert.match(r.c.status().status, /went on/);
    assert.match(r.logs.join(), log);
  }
});

test("人の依頼が、Stop フックの続きと重なっても、道具を使っても、止めない", async () => {
  const steered = rig({ reply: "hook", typed: () => true }); // 割り込みは、フックの続きより先に届く
  let looked = 0; // 後ろに積んだ依頼は、フックの続きの後に届く。続きの間(2 回目まで)は列にあり、その後は、始まりかけていて列に無い
  const queued = rig({ reply: "hook", queue: () => queued.sent.length > 0 && ++looked <= 2, started: () => looked > 2 });
  const plain = rig({ typed: () => true });
  for (const r of [steered, queued, plain]) {
    r.turn();
    r.turn();
    await r.advance(280);
    assert.deepEqual([r.sent.length, r.aborts, r.withdrawn, r.truncated.length, r.logs], [1, 0, 0, 0, []]);
  }
});

test("一言が届く前に、裏の作業の知らせで作業が始まったら、その作業を一言の返事と取り違えない", async () => {
  for (const extend of [false, true]) {
    const early = () => {
      if (r.sent.length) return;
      r.emit("system.notification", { kind: { type: "shell_detached_completed" } });
      r.emit("assistant.turn_start", {});
      r.usage();
      r.emit("assistant.message", { toolRequests: [] });
    };
    const r = rig({ ...(extend && off), early });
    r.turn();
    r.turn();
    if (extend) r.c.extend(60);
    await r.advance(280);
    assert.deepEqual([r.sent.length, r.aborts, r.truncated.length], [1, 0, 0]);
    assert.doesNotMatch(r.c.status().status, /stopped/);
    await r.advance(270);
    assert.equal(r.sent.length, 2); // 作業が済んだら、また待機になる
  }
});

test("一言が届く前に、ほかの依頼の終わりが届いても、一言の返事を待つ", async () => {
  const r = rig({ early: () => r.emit("session.idle", { mode: "interactive" }), slow: 2 });
  r.turn();
  r.turn();
  await r.advance(280);
  assert.deepEqual([r.entries.length, r.truncated.length], [1, 1]);
});

test("確かめている間に、一言が終わるか、人の依頼が届いたら、中断しない。履歴も消さない", async () => {
  for (const [reply, type, data, truncated] of [["tool", "session.idle", { mode: "interactive" }, 1], ["tool", "user.message", { content: "続けて" }, 0], [undefined, "user.message", { content: "続けて" }, 0]]) {
    let came = false;
    const queue = () => {
      if (r.sent.length && !came) r.emit(type, data, (came = true));
      return false;
    };
    const r = rig({ reply, queue });
    r.turn();
    r.turn();
    await r.advance(280);
    assert.deepEqual([r.sent.length, came, r.aborts, r.truncated.length], [1, true, 0, truncated], `${reply} ${type}`);
  }
});

test("一言の間に入った記録(モデルや設定の変更、予約、圧縮、! で動かしたコマンド)を、一言と一緒に消さない", async () => {
  const lasting = [["session.model_change"], ["session.mode_changed", { newMode: "plan" }], ["session.permission_grants_recorded"], ["session.service_tier_changed"], ["session.session_limits_changed"], ["session.context_changed"], ["session.schedule_created"], ["session.compaction_start"], ["session.canvas.recorded"], ["session.mode_notice_delivered"], ["instruction.update"], ["subagent.selected"], ["tool.user_requested"], ["tool.execution_complete", { isUserRequested: true }]];
  const others = [["session.background_tasks_changed", {}, { ephemeral: true }], ["session.usage_checkpoint"], ["session.info"], ["tool.execution_complete"], ["session.model_change", {}, { agentId: "sub" }]];
  for (const [when, setting] of [["返事を待つ間", { slow: 15 }], ["消す前の 0.3 秒", { breath: 10 }]])
    for (const [list, truncated] of [[lasting, 0], [others, 1]])
      for (const [type, data = {}, x] of list) {
        const r = rig(setting);
        r.turn();
        r.turn();
        await r.advance(280);
        assert.deepEqual([r.sent.length, r.entries.length], [1, 0]);
        r.emit(type, data, x);
        await rounds(200);
        assert.deepEqual([r.entries.length, r.truncated.length], [1, truncated], `${when} ${type}`);
      }

  const tool = rig({ reply: "tool", during: (emit) => emit("session.session_limits_changed", {}) });
  tool.turn();
  tool.turn();
  await tool.advance(280);
  assert.deepEqual([tool.aborts, tool.truncated.length], [1, 0]); // 頼まれていない作業は、間に記録が入っていても止める

  const moved = rig({ told: "<working_directory_changed>x</working_directory_changed>\n\n" }); // 作業フォルダを変えた知らせは、次の依頼に 1 回だけ付く
  moved.turn();
  moved.turn();
  await moved.advance(280);
  assert.deepEqual([moved.sent.length, moved.entries.length, moved.truncated.length], [1, 1, 0]);
});

test("たまっていた知らせを一言が一緒に受け取っても、収支に載せて保温を続ける。知らせは消さず、その続きの作業も止めない", async () => {
  for (const extend of [false, true]) {
    const r = rig({ ...(extend && off), slow: 15 });
    r.turn();
    r.turn();
    if (extend) r.c.extend(60);
    await r.advance(280);
    r.emit("system.notification", { kind: { type: "unclassified" } });
    await rounds(100);
    assert.deepEqual(r.entries.map((x) => x.ev), ["touch"]);
    assert.deepEqual([r.truncated.length, r.c.status().touched], [0, 1]);
    if (extend) assert.equal(r.timed.length, 1); // 席を外している間に、結果を知らせない
    await r.advance(270);
    await rounds(100);
    assert.deepEqual([r.sent.length, r.c.status().touched], [2, 2]);
  }
  const work = rig({ reply: "tool", during: (emit) => emit("system.notification", { kind: { type: "shell_detached_completed" } }) }); // 知らせを読んで、モデルが作業を始めた
  work.turn();
  work.turn();
  await work.advance(280);
  assert.deepEqual([work.aborts, work.truncated.length], [0, 0]);
  assert.deepEqual(work.entries.map((x) => x.ev).sort(), ["return", "touch"]);
  assert.ok(work.timer); // 作業が済んだら、また待機になる
});

test("一言への返事が 1 回の呼び出しで終わらなかったら、その待機ではもう送らない", async () => {
  for (const [setting, reply, log] of [[{}, "hook", /could not withdraw/], [off, "hook", /could not withdraw/], [{}, "tool", /could not stop/]]) {
    const r = rig({ ...setting, reply, stuck: true }); // 取り下げも、止めるのも効かない
    r.turn();
    r.turn();
    if (setting === off) r.c.extend(60);
    await r.advance(3600);
    assert.equal(r.sent.length, 1);
    assert.deepEqual([r.entries[0].cost, r.c.status().touched], [2.4, 1]); // 1.2 が 2 回でも、一言は 1 つ
    assert.match(r.c.status().status, /went on/);
    assert.match(r.logs.join(), log);
  }
});

test("席を外している間の Stop フックの続きでは、時間を決めた延長を終えない", async () => {
  const r = rig(off);
  r.turn();
  r.c.extend(60);
  await r.advance(280);
  r.emit("user.message", { content: "裏の作業の知らせ", source: "system" });
  r.usage();
  r.emit("hook.end", { hookType: "agentStop", success: true, output: { decision: "block", reason: "検査して" } });
  r.emit("user.message", { content: "検査して" });
  r.usage();
  r.emit("session.idle", { mode: "interactive" });
  assert.equal(r.c.status().timed.state, "running");
  r.emit("user.message", { content: "検査して" }); // 待機に戻った後なら、同じ文でも人の依頼
  assert.equal(r.c.status().timed, null);

  const allowed = rig(off);
  allowed.turn();
  allowed.c.extend(60);
  await allowed.advance(280);
  allowed.emit("hook.end", { hookType: "agentStop", success: true, output: { decision: "approve", reason: "続けて" } });
  allowed.emit("user.message", { content: "続けて" }); // フックは止めていないので、人の依頼
  assert.equal(allowed.c.status().timed, null);
});

test("列から出たばかりで、まだ届いていない依頼があれば、履歴に手を付けない", async () => {
  const r = rig({ started: () => r.sent.length > 0 });
  r.turn();
  r.turn();
  await r.advance(280);
  assert.deepEqual([r.sent.length, r.truncated.length], [1, 0]);
});

test("時間を決めた延長: 送っている間に戻っても、その 1 回を収支に数える", async () => {
  for (const n of [1, 3]) {
    const r = rig({ ...off, typed: () => r.sent.length === n });
    r.turn();
    r.c.extend(60);
    await r.advance(3600);
    assert.equal(r.sent.length, n);
    const { touches, spent } = last(r).result;
    assert.deepEqual([touches, +spent.toFixed(6)], [n, +(1.2 * n).toFixed(6)]);
  }
});

test("送っている間に autopilot へ切り替えて、続きが始まらなくても、時間切れを待たずに片付ける", async () => {
  const r = rig({ reply: "switch" });
  r.turn();
  r.turn();
  await r.advance(280);
  assert.deepEqual([r.entries.length, r.truncated.length, r.aborts], [1, 0, 0]);
  await r.advance(280);
  assert.equal(r.sent.length, 1);
  assert.match(r.c.status().status, /autopilot mode/);

  const typed = rig({ reply: "switch", typed: () => true }); // 続きを打ってから切り替えた
  typed.turn();
  typed.turn();
  await typed.advance(280);
  typed.emit("session.mode_changed", { newMode: "interactive" });
  typed.c.extend(30);
  await typed.advance(280);
  assert.equal(typed.sent.length, 2);
});

test("待機中に plan や autopilot へ切り替えたら送らない。延長も始めない。対話に戻せばできる", async () => {
  for (const newMode of ["plan", "autopilot"]) {
    const reason = new RegExp(`${newMode} mode`);
    const r = rig();
    r.turn();
    r.turn();
    r.emit("session.mode_changed", { newMode });
    assert.match(r.c.status().status, reason);
    assert.equal(r.c.status().next, null);
    r.emit("session.mode_changed", { newMode: "interactive" }); // 送る時までに戻せば、続ける
    assert.match(r.c.status().status, /^next check/);
    assert.ok(r.c.status().next);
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

    const after = rig(); // 依頼が plan などのまま終わり、席を立つ前に対話へ戻す
    after.turn();
    after.emit("user.message", { content: "依頼" });
    after.usage();
    after.emit("session.idle", { mode: newMode });
    after.c.refresh(); // 設定画面を開いた時
    assert.match(after.c.status().status, reason);
    assert.equal(after.timer, null);
    after.emit("session.mode_changed", { newMode: "interactive" });
    after.c.extend(30);
    await after.advance(280);
    assert.equal(after.sent.length, 1);

    let on = false;
    const turnedOn = rig({ enabled: () => on });
    turnedOn.turn();
    turnedOn.emit("session.mode_changed", { newMode });
    turnedOn.c.refresh();
    assert.equal(turnedOn.c.status().status, "off");
    on = true;
    turnedOn.c.refresh();
    assert.match(turnedOn.c.status().status, reason);
  }
});

test("送信待ちの依頼があれば送らない。確かめられない時も送らない", async () => {
  const fail = () => {
    throw new Error("closed");
  };
  for (const queue of [() => true, fail]) {
    const r = rig({ queue });
    r.turn();
    r.turn();
    await r.advance(600);
    assert.equal(r.sent.length, 0);
  }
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
  const r = rig({ typed: () => true });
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

  const typed = rig({ ...off, typed: () => true }); // 1 回目を送っている間に戻った
  typed.turn();
  typed.c.extend(30);
  await typed.advance(3600);
  assert.equal(typed.sent.length, 1);
});

test("時間を決めた延長: 普段の保温の判定中に始めても、一言は 1 回だけ送る", async () => {
  let press = () => {};
  const r = rig({ slow: 50, checking: () => press() });
  r.turn();
  r.turn();
  press = () => {
    press = () => {};
    r.c.extend(30);
  };
  await r.advance(275);
  await rounds(500);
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
