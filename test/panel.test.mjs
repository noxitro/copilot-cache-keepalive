import assert from "node:assert/strict";
import { test } from "node:test";
import { describe, startPanel } from "../extensions/cache-keepalive/panel.mjs";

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
    "waiting for a turn", "turn in progress", "user message pending", "too late: cache already expired", "warm-up returned no usage",
    "stopped: warm-ups did not hit the cache", "stopped: the warm-up did not hit the cache", "error: boom",
    "not warming: would-not-pay", "not warming: few-turns", "not warming: loss-limit", "not warming: max-touches", "not warming: no-ttl",
    "not warming: plan mode", "not warming: model_change", "not warming: cache lifetime or price unknown for this model",
  ]) assert.doesNotMatch(Object.values(at(s)).join(""), /[a-z]/i, s);
  assert.equal(at("not warming: plan mode").title, "今回は保温しません");
  assert.match(at("next check at x", { next: Date.now() }).reason, /次の判定は \d+:\d\d/);
});

test("設定画面: 正しい要求だけが設定を変える", async () => {
  let mode = "auto";
  let locked = false;
  const p = await startPanel({ state: () => ({ mode, locked }), setMode: (m) => (mode = m) });
  const origin = new URL(p.url).origin;
  const post = (body, headers = {}, url = p.url) => fetch(url + "mode", { method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body }).then((r) => r.status);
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
    locked = true;
    assert.equal(await post('{"mode":"on"}'), 409);
    assert.equal(mode, "off");
  } finally {
    p.close();
  }
});
