import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unwatchFile, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { openLedger } from "../extensions/cache-keepalive/ledger.mjs";

// 拡張の写しを、作り物の SDK の隣に置いて動かす。記録も一時フォルダに書く
const root = mkdtempSync(join(tmpdir(), "ck-"));
const sdk = join(root, "node_modules/@microsoft/copilot-sdk");
mkdirSync(sdk, { recursive: true });
writeFileSync(join(sdk, "package.json"), '{ "type": "module", "exports": { "./extension": "./extension.js" } }');
writeFileSync(join(sdk, "extension.js"), "export const joinSession = (options) => globalThis.joinSession(options);\n");
const source = fileURLToPath(new URL("../extensions/cache-keepalive/", import.meta.url));
mkdirSync(join(root, "extension"));
for (const f of readdirSync(source).filter((f) => f.endsWith(".mjs"))) copyFileSync(join(source, f), join(root, "extension", f)); // cpSync は、パスに日本語があると別の所へ写すことがある
process.env.COPILOT_HOME = join(root, "home");
delete process.env.COPILOT_CACHE_KEEPALIVE;
const ledger = openLedger();
after(() => {
  unwatchFile(ledger.requests);
  rmSync(root, { recursive: true, force: true });
});

const tokenDetails = [["input", 200], ["cache_read", 10], ["cache_write", 250], ["output", 1000]].map(([tokenType, c]) => ({ tokenType, batchSize: 1e6, costPerBatch: c * 1e9 }));

/** 会話を 1 つ開く。age は、最後の応答からの秒数。 */
async function open(sessionId, { env } = {}) {
  let send;
  let command;
  const logs = [];
  globalThis.joinSession = async (options) => {
    command = options.commands[0].handler;
    return { sessionId, on: (f) => (send = f), log: async (text) => logs.push(text), rpc: {} };
  };
  if (env) process.env.COPILOT_CACHE_KEEPALIVE = env;
  await import(`${pathToFileURL(join(root, "extension/extension.mjs"))}?${sessionId}`);
  delete process.env.COPILOT_CACHE_KEEPALIVE;
  const emit = (type, data, age = 0) => send({ type, data, id: type, timestamp: new Date(Date.now() - age * 1000).toISOString() });
  return {
    logs,
    ask: (age) => emit("user.message", { content: "依頼" }, age),
    answer: (age = 0) => {
      emit("assistant.usage", { model: "claude-sonnet-5.5", interactionType: "conversation-agent", inputTokens: 100_000, outputTokens: 200, cacheReadTokens: 99_000, cacheWriteTokens: 1000, duration: 0, cacheExpiresAt: new Date(Date.now() + (300 - age) * 1000).toISOString(), copilotUsage: { totalNanoAiu: 1.2e9, tokenDetails } }, age);
      emit("session.idle", { mode: "interactive" }, age);
    },
    type: (args) => command({ args }),
  };
}

/** f の間に、どの会話の延長がどうなったか。 */
async function changes(f) {
  const n = ledger.read().length;
  const seen = () => Object.fromEntries(ledger.read().slice(n).filter((x) => x.ev === "timed").map((x) => [x.session, x.state]));
  await f(seen);
  return seen();
}
/** 合図を書くと、どの会話の延長がどうなるか。混んだ PC では遅れるので、want がそろうまで待ち、余分が届かないかも見る。 */
async function signal(x, want) {
  const pause = () => new Promise((r) => setTimeout(r, 900));
  const got = await changes(async (seen) => {
    writeFileSync(ledger.requests, JSON.stringify(x));
    await pause();
    for (let i = 0; i < 20 && !isDeepStrictEqual(seen(), want); i++) await pause();
  });
  assert.deepEqual(got, want);
}

test("合図は、キャッシュが残っている会話と実行中の会話だけに効き、宛先があれば、その会話だけに効く", async () => {
  ledger.setMode("off"); // 設定がオフでも効く
  const [idle, busy, , expired, locked] = [await open("idle"), await open("busy"), await open("new"), await open("expired"), await open("locked", { env: "off" })];
  for (const [s, age] of [[idle, 0], [expired, 310], [locked, 0]]) {
    s.ask(age);
    s.answer(age);
  }
  busy.ask();
  await signal({ minutes: 60 }, { idle: "running", busy: "pending" });
  await signal({ minutes: 0, session: "busy" }, { busy: "ended" });
  await signal({ minutes: 0 }, { idle: "ended" });
  await signal({ minutes: 30, session: ["busy", "expired"] }, { busy: "pending" });
  await signal({ minutes: 30, session: "" }, {});
  await locked.type("30");
  assert.match(locked.logs.at(-1), /固定されている/);
});

test("コマンド: 時間を渡すと始め、stop と off で取りやめる", async () => {
  const s = await open("typed");
  s.ask();
  s.answer();
  for (const end of ["stop", "off"]) {
    assert.deepEqual(await changes(() => s.type("30分")), { typed: "running" });
    assert.match(s.logs.at(-1), /まで延長しています.*送信は最大 \d 回/);
    assert.deepEqual(await changes(() => s.type(end)), { typed: "ended" }, end);
  }
  assert.equal(ledger.mode(), "off");
});
