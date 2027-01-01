import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { collect, minutesOf, watchRequests } from "../extensions/cache-keepalive/extend.mjs";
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
  const reply = () => {
    for (const s of ["s1", "s2", "s3"]) ledger.add({ ev: "timed", t: Date.now() / 1000, session: s, model: `model-${s}`, state: "ended", reason: "timed: not-needed", until: Date.now() });
  };
  t.after(
    watchRequests(ledger.requests, (x) => {
      got.push(x);
      setTimeout(reply, got.length === 1 ? 0 : 1600); // 2 回目は、混んだ PC のように遅れて返す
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

test("合図: 書いた時だけ動く。属性や権限が変わっただけでは、残っている合図を使わない", async (t) => {
  const file = join(temp(t), "extend.json");
  writeFileSync(file, '{"minutes": 60}');
  const got = [];
  t.after(watchRequests(file, (x) => got.push(x.minutes)));
  const pause = () => new Promise((r) => setTimeout(r, 900));
  await pause();
  for (const mode of [0o444, 0o644]) {
    chmodSync(file, mode);
    await pause();
  }
  assert.deepEqual(got, []);
  writeFileSync(file, '{"minutes": 60}'); // 同じ中身でも、書けば合図になる
  for (let i = 0; i < 20 && !got.length; i++) await pause(); // 混んだ PC では遅れる
  assert.deepEqual(got, [60]);
});

test("合図: ファイルを空にしてから書き終えるまでの間に見に行っても、1 回だけ動く", (t) => {
  const file = join(temp(t), "extend.json");
  writeFileSync(file, '{"minutes": 60}');
  const got = [];
  let see; // 見に行くたびに、変わっていれば呼ばれるもの
  watchRequests(file, (x) => got.push(x.minutes), (_file, _options, call) => (see = call));
  const looks = (...stats) => stats.reduce((before, stat) => (see(stat, before), stat));
  looks({ size: 15, mtimeMs: 1 }, { size: 0, mtimeMs: 2 }, { size: 15, mtimeMs: 3 }); // 空の時に見ても、読む時には書き終わっている
  assert.deepEqual(got, [60]);
  looks({ size: 15, mtimeMs: 3 }, { size: 0, mtimeMs: 4 }, { size: 15, mtimeMs: 4 }); // 更新の時刻が粗いファイルシステム
  assert.deepEqual(got, [60, 60]);
  looks({ size: 15, mtimeMs: 4 }, { size: 15, mtimeMs: 4 }, { size: 0, mtimeMs: 0 }); // 属性が変わった後に、消えた
  assert.deepEqual(got, [60, 60]);
});

test("合図への返事: 無い間は待ち足し、遅れて届き始めたら、あと 1 回だけ待つ", async () => {
  for (const [sizes, reads, size] of [[[2, 3], 1, 2], [[0, 1, 2, 3], 3, 2], [[0, 0, 0, 0, 0, 0, 1], 6, 0]]) {
    let n = 0;
    let waited = 0;
    const replies = await collect(() => ({ size: sizes[n++] }), async (ms) => (waited += ms));
    assert.deepEqual([n, replies.size, waited], [reads, size, 1500 + 500 * (reads - 1)]);
  }
});

test("extend.bat は、引数をそのまま渡す。引数が無ければ 60 分を頼み、窓を閉じる前に待つ", { skip: process.platform !== "win32" }, async (t) => {
  const home = temp(t);
  const bat = fileURLToPath(new URL("../extensions/cache-keepalive/extend.bat", import.meta.url));
  const run = (...args) =>
    new Promise((r) => {
      const child = execFile("cmd.exe", ["/d", "/c", bat, ...args], { env: { ...process.env, COPILOT_HOME: home } }, (e, out) => {
        assert.equal(e?.code, 1); // 開いている会話が無い
        r([JSON.parse(readFileSync(openLedger(join(home, "cache-keepalive")).requests, "utf8")), /\. \. \.\s*$/.test(out)]); // 「続行するには…. . .」で待ったか
      });
      child.stdin.end();
    });
  assert.deepEqual(await run("30分", "--session", "s1,s2"), [{ minutes: 30, session: ["s1", "s2"] }, false]);
  assert.deepEqual(await run(), [{ minutes: 60 }, true]);
});
