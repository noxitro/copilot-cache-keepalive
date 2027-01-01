import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { attachKeepalive } from "../extensions/cache-keepalive/keepalive.mjs";
import { openLedger } from "../extensions/cache-keepalive/ledger.mjs";

const tokenDetails = [["input", 200], ["cache_read", 10], ["cache_write", 250], ["output", 1000]].map(([tokenType, c]) => ({ tokenType, batchSize: 1e6, costPerBatch: c * 1e9 }));

test("取り込む側は、会話を渡すだけで、始める・取りやめる・様子を見ることができる", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ck-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let send;
  const seen = [];
  const keepalive = attachKeepalive({ sessionId: "mine", on: (f) => (send = f), rpc: {} }, { dir, onChange: (state, result) => seen.push([state, result]) });
  const emit = (type, data) => send({ type, data, id: type, timestamp: new Date().toISOString() });
  assert.deepEqual(keepalive.state(), { active: false, title: "", reason: "", until: null, result: null });

  const none = keepalive.extend(60); // まだ応答が無い
  assert.deepEqual([none.active, none.reason, none.until], [false, "残っているキャッシュが無いため", null]);

  emit("user.message", { content: "依頼" });
  emit("assistant.usage", { model: "claude-sonnet-5.5", inputTokens: 100_000, outputTokens: 200, cacheReadTokens: 99_000, cacheWriteTokens: 1000, duration: 0, cacheExpiresAt: new Date(Date.now() + 300_000).toISOString(), copilotUsage: { totalNanoAiu: 1.2e9, tokenDetails } });
  emit("session.idle", { mode: "interactive" });
  assert.equal(keepalive.controller.status().next, null); // 頼まれるまでは送らない

  const long = keepalive.extend(600);
  assert.equal(long.active, false);
  assert.match(long.reason, /^得になるのは \d+ 分まで/);

  const on = keepalive.extend(60);
  assert.equal(on.active, true);
  assert.match(on.title, /まで延長しています/);
  assert.ok(Math.abs(on.until - Date.now() - 3600_000) < 5000);
  assert.deepEqual(seen.at(-1), [on, undefined]);

  const ledger = openLedger(dir);
  for (const [session, spent, saved, timed] of [["mine", 2, 1, true], ["mine", 4, 10, true], ["mine", 1, 99], ["other", 1, 99, true]]) ledger.add({ ev: "return", t: 1, session, touches: 3, spent, saved, timed });
  const off = keepalive.extend(0);
  assert.deepEqual([off.active, off.until, off.result], [false, null, { touches: 3, spent: 4, saved: 10, net: 6 }]);
  assert.equal(seen.at(-1)[0].title, "延長を取りやめました");
  assert.deepEqual(ledger.read().filter((x) => x.ev === "timed").map((x) => x.state), ["ended", "ended", "running", "ended"]);
});
