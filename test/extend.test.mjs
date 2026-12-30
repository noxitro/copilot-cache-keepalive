import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { minutesOf, watchRequests } from "../extensions/cache-keepalive/extend.mjs";
import { openLedger } from "../extensions/cache-keepalive/ledger.mjs";

const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ck-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("時間の書き方", () => {
  for (const [text, minutes] of [["60", 60], ["30分", 30], ["30 min", 30], ["1h", 60], ["1.5時間", 90], ["３０分", 30], ["0", 0]]) assert.equal(minutesOf(text), minutes, text);
  for (const text of [undefined, "", "on", "-5", "1日", "60 x", "25h", "stop"]) assert.equal(minutesOf(text), null, String(text));
});

test("時間を決めて延ばした分は、普段の保温の損失の上限に数えない", (t) => {
  const ledger = openLedger(temp(t));
  ledger.add({ ev: "touch", t: 100, cost: 1, hit: true });
  ledger.add({ ev: "touch", t: 100, cost: 7, hit: true, timed: true });
  ledger.add({ ev: "return", t: 100, saved: 20, timed: true });
  ledger.add({ ev: "timed", t: 100, state: "running" });
  assert.equal(ledger.summary().net, 12);
  assert.equal(ledger.summary(0, { timed: false }).net, -1);
  ledger.add({ ev: "return", t: 100, saved: 20, timed: true, rest: 4 }); // 普段の保温も混ざっていた待機
  assert.equal(ledger.summary().net, 32);
  assert.equal(ledger.summary(0, { timed: false }).net, 3);
});

test("合図: 書いたコマンドが会話に届き、頼んだ会話の返事だけを表示する。前からあった合図と、形の違うものは使わない", async (t) => {
  const home = temp(t);
  const ledger = openLedger(join(home, "cache-keepalive"));
  ledger.setMode("off"); // 置き場所を作る
  writeFileSync(ledger.requests, '{"minutes": 5}');
  const got = [];
  t.after(
    watchRequests(ledger.requests, (x) => {
      got.push(x);
      for (const s of ["s1", "s2", "s3"]) ledger.add({ ev: "timed", t: Date.now() / 1000, session: s, model: `model-${s}`, state: "ended", reason: "timed: not-needed", until: Date.now() });
    }),
  );
  const run = (...args) =>
    new Promise((r) => execFile(process.execPath, [fileURLToPath(new URL("../extensions/cache-keepalive/extend.mjs", import.meta.url)), ...args], { env: { ...process.env, COPILOT_HOME: home } }, (e, out) => r([e?.code ?? 0, out])));
  assert.equal((await run("abc"))[0], 2);
  assert.equal((await run("30", "--sesion", "x"))[0], 2);
  await new Promise((r) => setTimeout(r, 300)); // 見張りが始まるのを待つ
  const names = (out) => [...out.matchAll(/^(model-\w+): 延長は要りません/gm)].map((m) => m[1]);
  const [code, out] = await run("1h", "--session", "s1,s3");
  assert.deepEqual(got, [{ minutes: 60, session: ["s1", "s3"] }]);
  assert.deepEqual([code, names(out)], [0, ["model-s1", "model-s3"]]);
  assert.deepEqual(names((await run("30"))[1]), ["model-s1", "model-s2", "model-s3"]);
  writeFileSync(ledger.requests, '{"minutes": "30"}');
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(got.length, 2);
});
