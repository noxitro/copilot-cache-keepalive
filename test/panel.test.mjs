import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { describe, describeTimed, startPanel } from "../extensions/cache-keepalive/panel.mjs";

const good = { evidence: true, eligible: 40, minEvidence: 20, net: 5, risk: 0.02 };
const at = (status, x = {}) => describe({ mode: "auto", assessment: good, live: { status, ...x } });

test("おまかせで見送る理由を、数字つきで 1 つだけ出す", () => {
  const why = (x) => describe({ mode: "auto", assessment: { ...good, evidence: false, ...x }, live: { status: "off" } }).reason;
  assert.match(why({ eligible: 3 }), /3 \/ 20 件/);
  assert.match(why({ eligible: 0, error: "session-store.db not found" }), /0 \/ 20 件/);
  assert.match(why({ net: -1 }), /節約にならない/);
  assert.match(why({ risk: 0.154 }), /15%/);
  assert.match(why({ error: "no such column" }), /読めない/);
});

test("controller の記録を、英語のまま画面に出さない", () => {
  for (const s of [
    "waiting for a turn", "turn in progress", "user message pending", "too late: cache already expired", "stopped: the warm-up returned no usage",
    "stopped: warm-ups did not hit the cache", "stopped: the warm-up did not hit the cache", "stopped: work went on after the warm-up", "error: boom",
    "not warming: would-not-pay", "not warming: few-turns", "not warming: loss-limit", "not warming: max-touches", "not warming: no-ttl",
    "not warming: plan mode", "not warming: model_change", "not warming: compaction_complete", "not warming: cache lifetime or price unknown for this model",
    "timed: would-not-pay", "timed: not-needed", "timed: no-turn", "timed: done", "timed: cancelled",
  ]) {
    assert.doesNotMatch(Object.values(at(s)).join(""), /[a-z]/i, s);
    assert.doesNotMatch(Object.values(describeTimed({ state: "ended", reason: s, until: 0 })).join(""), /[a-z]|undefined/i, s);
  }
  assert.equal(at("not warming: plan mode").title, "今回は保温しません");
  for (const s of ["work went on after the warm-up", "the warm-up returned no usage"]) assert.equal(at("stopped: " + s).title, "保温を止めています");
  assert.equal(at("error: boom").reason, "エラーが起きたため");
  assert.match(at("next check at x", { next: Date.now() }).reason, /次の判定は \d+:\d\d/);
  assert.equal(at("next check at x", { next: null }).reason, "いま保温しています"); // 送っている間は、次の時刻が無い
});

test("時間を決めた延長が動いていれば、設定によらず、いつまでかと見込みを出す", () => {
  const until = Date.now();
  const show = (timed, mode = "off") => describe({ mode, assessment: good, live: { status: "off", timed: { until, ...timed } } });
  assert.match(show({ state: "pending" }).title, /^\d+:\d\d まで延長します$/);
  const running = show({ state: "running", plan: { cost: 12.7, gain: 19.8 } });
  assert.equal(running.reason, "約 7.1 クレジットの節約の見込み");
  assert.equal(running.caution, "PC がスリープすると止まります");
  assert.equal(show({ state: "pending" }).caution, undefined);
  assert.match(show({ state: "ended", reason: "timed: would-not-pay", plan: { longest: 40 } }).reason, /40 分まで/);
  assert.match(show({ state: "ended", reason: "timed: would-not-pay", plan: { longest: 0 } }).reason, /節約にならない/);
  assert.match(show({ state: "ended", reason: "too late: cache already expired" }).reason, /期限が切れた/);
});

test("設定画面: ダブルクリックの 2 回目は受けず、普通のクリックとキーボードの操作は受ける", () => {
  let click;
  const sent = [];
  const element = { toggleAttribute() {}, querySelectorAll: () => [], contains: () => false, addEventListener: (type, f) => type === "click" && (click = f) };
  runInNewContext(readFileSync(new URL("../extensions/cache-keepalive/ui/app.js", import.meta.url), "utf8"), {
    Intl,
    setInterval() {},
    addEventListener() {},
    document: { getElementById: () => element, querySelector: () => element, addEventListener() {} },
    fetch: async (path, x) => {
      if (x) sent.push(x.body);
      throw new Error();
    },
  });
  for (const [minutes, detail] of [["60", 1], ["0", 2], ["30", 0], [undefined, 1]]) click({ detail, target: { dataset: { minutes } } }); // detail は、続けて押した回数。キーボードなら 0
  assert.deepEqual(sent, ['{"minutes":60}', '{"minutes":30}']);
});

test("設定画面: 前回の延長は、延ばした会話だけに出す", async () => {
  const code = readFileSync(new URL("../extensions/cache-keepalive/ui/app.js", import.meta.url), "utf8");
  const show = async (extended) => {
    const all = {};
    const get = (id) => (all[id] ??= { textContent: "", toggleAttribute() {}, querySelectorAll: () => [], contains: () => false, addEventListener() {} });
    const state = { title: "", reason: "", mode: "auto", estimate: null, actual: { touches: 0 }, extended };
    runInNewContext(code, { Intl, setInterval() {}, addEventListener() {}, document: { getElementById: get, querySelector: () => get("main"), addEventListener() {} }, fetch: async () => ({ ok: true, json: async () => state }) });
    await new Promise(setImmediate);
    return [all["extended-row"].hidden, all.extended?.textContent];
  };
  assert.deepEqual(await show(null), [true, undefined]);
  assert.deepEqual(await show({ touches: 13, net: 6.07 }), [false, "6.1 クレジット節約(13 回)"]);
  assert.deepEqual(await show({ touches: 2, net: -1.28 }), [false, "1.3 クレジット増加(2 回)"]);
});

test("設定画面: 正しい要求だけが設定を変える", async () => {
  let mode = "auto";
  let locked = false;
  let minutes = null;
  const p = await startPanel({ state: () => ({ mode, locked, extendLocked: locked }), setMode: (m) => (mode = m), extend: (m) => (minutes = m) });
  const origin = new URL(p.url).origin;
  const post = (body, headers = {}, url = p.url, path = "mode") => fetch(url + path, { method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body }).then((r) => r.status);
  try {
    assert.equal((await fetch(p.url)).status, 200);
    assert.equal((await fetch(origin + "/")).status, 404);
    assert.equal((await fetch(p.url + "panel.mjs")).status, 404);
    assert.equal((await fetch(p.url + "constructor")).status, 404);
    assert.equal(await post('{"mode":"on"}', { origin: "https://example.com" }), 403);
    assert.equal(await post('{"mode":"on"}', { "content-type": "text/plain" }), 403);
    assert.equal(await post('{"mode":"on"}', {}, origin + "/x/"), 404);
    assert.equal(await post('{"mode":"max"}'), 400);
    assert.equal(await post("x"), 400);
    assert.equal(mode, "auto");
    assert.equal(await post('{"mode":"off"}'), 200);
    assert.equal(mode, "off");
    const extend = (body, headers) => post(body, headers, p.url, "extend");
    assert.equal(await extend('{"minutes":60}', { origin: "https://example.com" }), 403);
    for (const body of ['{"minutes":45}', '{"minutes":"60"}', '{"mode":"on"}', "null"]) assert.equal(await extend(body), 400, body);
    assert.equal(minutes, null);
    assert.equal(await extend('{"minutes":60}'), 200);
    assert.equal(minutes, 60);
    assert.equal(await extend('{"minutes":0}'), 200);
    assert.equal(minutes, 0);
    locked = true;
    assert.equal(await post('{"mode":"on"}'), 409);
    assert.equal(await extend('{"minutes":30}'), 409);
    assert.equal(mode, "off");
    assert.equal(minutes, 0);
  } finally {
    p.close();
  }
});
