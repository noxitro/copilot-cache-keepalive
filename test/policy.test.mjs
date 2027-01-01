import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS, decide, economics, inWindow, planFor, returnRate } from "../extensions/cache-keepalive/policy.mjs";
import { lossProbability, replay } from "../extensions/cache-keepalive/replay.mjs";

const sonnet = { read: 10, write: 250, output: 1000 };
const base = { k: 1, prefix: 100_000, tail: 500, price: sonnet, ttl: 300, userTurns: 3 };
const always = () => 0.5;

test("費用と節約は手計算と合う", () => {
  const e = economics({ prefix: 100_000, tail: 1000, price: sonnet });
  assert.ok(Math.abs(e.cost - (99_000 * 10 + 1065 * 250 + 30 * 1000) / 1e6) < 1e-9);
  assert.ok(Math.abs(e.gain - ((100_000 - 1000 - 17_000) * 240) / 1e6) < 1e-9);
});

test("時間を決めた延長: 要る回数と、得になる一番長い時間", () => {
  const x = { prefix: 100_000, tail: 500, price: sonnet };
  const at = (minutes, ttl, y = {}) => planFor({ ...x, ttl, aheadSec: minutes * 60, leftSec: ttl - 20, ...y });
  assert.deepEqual([2, 3, 30, 60].map((m) => at(m, 300).touches), [0, 1, 7, 13]); // 押すまでの 20 秒と、遅れて戻る 2 分も覆う
  assert.deepEqual([27, 28, 30, 60].map((m) => at(m, 1800).touches), [0, 1, 1, 2]);
  const { longest } = at(1, 300);
  assert.equal(longest % 5, 0);
  assert.equal(at(longest, 300).pays, true);
  assert.equal(at(longest + 10, 300).pays, false);
  const { touches, cost, gain } = at(longest, 300);
  assert.ok(cost * DEFAULTS.safety <= gain && touches > 0);
  const hour = at(60, 300, { tail: 4000 });
  assert.equal(hour.cost, hour.first + 12 * hour.next);
  assert.ok(Math.abs(hour.first - hour.next - (4000 * (sonnet.write - sonnet.read)) / 1e6) < 1e-9); // 直前の応答を書くのは 1 回だけ
  assert.deepEqual([at(30, 300, { prefix: 15_000 }).pays, at(30, 300, { prefix: 15_000 }).longest], [false, 0]); // 共通の部分しか無い
});

test("救える区間は、前の保温の期限の後から今回の保温の期限まで", () => {
  assert.equal(inWindow(300, 1, 300, 270), false); // 保温しなくても間に合う
  assert.equal(inWindow(301, 1, 300, 270), true);
  assert.equal(inWindow(570, 1, 300, 270), true);
  assert.equal(inWindow(571, 1, 300, 270), false);
  assert.equal(inWindow(571, 2, 300, 270), true);
});

test("戻る割合: 記録が無ければ初期値、溜まれば記録に寄る", () => {
  assert.equal(returnRate([], 300)(1), 0.2);
  assert.ok(returnRate(Array(500).fill(null), 300)(1) < 0.01);
  assert.ok(returnRate(Array(500).fill(400), 300)(1) > 0.95);
  assert.equal(returnRate(Array(500).fill(60), 300)(1), 0.2); // すぐ戻った待機は判定の材料にならない
});

test("送らない条件", () => {
  assert.equal(decide({ ...base, rate: always }).send, true);
  assert.equal(decide({ ...base, rate: always, ttl: null }).reason, "no-ttl");
  assert.equal(decide({ ...base, rate: always, userTurns: 1 }).reason, "few-turns");
  assert.equal(decide({ ...base, rate: always, netLoss: 5 }).reason, "loss-limit");
  assert.equal(decide({ ...base, rate: always, k: DEFAULTS.maxTouches + 1 }).reason, "max-touches");
  assert.equal(decide({ ...base, rate: () => 0.001 }).reason, "would-not-pay");
  assert.equal(decide({ ...base, rate: always, prefix: 15_000 }).reason, "would-not-pay"); // 文脈が小さい
});

test("再生: 戻らない使い方では損失の上限で止まる", () => {
  const eps = Array.from({ length: 80 }, (_, i) => ({ ...base, t: i * 7200, gap: null })); // 1 週間に収まる
  const r = replay(eps);
  assert.ok(r.spent < DEFAULTS.lossLimit + 1, `spent ${r.spent}`);
  assert.equal(r.saved, 0);
});

test("再生: 期限の少し後に戻る使い方では黒字、期限内に戻る使い方では何もしない", () => {
  const r = replay(Array.from({ length: 50 }, (_, i) => ({ ...base, t: i * 3600, gap: 420 })));
  assert.equal(r.recovered, 50);
  assert.ok(r.net > 0);
  assert.equal(replay(Array.from({ length: 50 }, (_, i) => ({ ...base, t: i * 3600, gap: 120 }))).touches, 0);
});

test("再生: 後の記録を先取りしない", () => {
  const a = Array.from({ length: 30 }, (_, i) => ({ ...base, t: i * 86400, gap: 420 }));
  const b = Array.from({ length: 300 }, (_, i) => ({ ...base, t: 1e9 + i * 86400, gap: null }));
  assert.equal(replay([...a, ...b]).recovered, replay(a).recovered);
});

test("赤字の確率: 1 件の大当たりだけでは黒字と認めない", () => {
  assert.ok(lossProbability([{ net: 10 }, ...Array(40).fill({ net: -0.1 })].map((x, i) => ({ ...x, session: i }))) > 0.1);
  assert.equal(lossProbability(Array.from({ length: 40 }, (_, i) => ({ net: 1, session: i }))), 0);
  assert.equal(lossProbability([]), 1);
});

test("赤字の確率: 答えが式で分かる例と合う", () => {
  // 黒字のセッションが 1 つだけなら、引き直しで 1 度も当たらない確率は (1 - 1/n)^n
  for (const n of [50, 300, 822]) {
    const each = Array.from({ length: n }, (_, i) => ({ session: `s${i}`, net: i === 7 ? 10 : 0 }));
    const want = (1 - 1 / n) ** n;
    assert.ok(Math.abs(lossProbability(each) - want) < 0.03, `n=${n}: ${lossProbability(each)} / ${want}`);
  }
});
