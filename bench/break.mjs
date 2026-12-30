#!/usr/bin/env node
// 席を離れる間だけキャッシュを延ばした時の損得を、モデルと時間ごとに出す。使い方は README.md
// 何も付けなければ見積もりだけで、モデルは呼ばない。--yes を付けた時だけ、作り物の会話を送って測る(クレジットが減る)。
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createController } from "../extensions/cache-keepalive/controller.mjs";
import { ttlOfModel } from "../extensions/cache-keepalive/history.mjs";
import { DEFAULTS, planFor, stepOf } from "../extensions/cache-keepalive/policy.mjs";

const M = 1e6;
const TAIL = 1000; // 直前の応答の長さ(見積もり用)
const PRESS = 30; // 応答が終わってからボタンを押すまで(秒。見積もり用)
const LATE = 1; // 測る時は、予定よりこれだけ遅れて戻る。30 分ちょうどだと GPT 系の寿命と重なり、結果が定まらない
const ASK = "Reference text, no action needed. Reply only: OK\n\n";

/** モデルの一覧にある単価を、クレジット / 100 万トークンにそろえる。割引中のモデルは割引後の値。 */
export function priceOfModel(billing, tokens = 0) {
  const t = billing?.tokenPrices;
  const p = t?.longContext && tokens > t.maxPromptTokens ? t.longContext : t;
  if (!(p?.cacheReadPrice > 0) || !(p.outputPrice > 0)) return null;
  const f = ((1 - (billing.promo?.discountPercent ?? 0) / 100) * M) / (t.batchSize || M);
  // 書き込みの単価が無いモデルは、入力の単価で読み直しになる
  return { read: p.cacheReadPrice * f, write: (p.cacheWritePrice || p.inputPrice) * f, output: p.outputPrice * f };
}

/** minutes 分だけ延ばし、予定どおりに戻った時の、送る回数(sent)と費用(クレジット)。plugin の判定と同じ関数で出す。 */
export function plan({ price, ttl, tokens, minutes, tail = TAIL }, o = DEFAULTS) {
  const p = planFor({ aheadSec: minutes * 60, leftSec: ttl - PRESS, prefix: tokens, tail, price, ttl }, o);
  const cold = ((tokens - o.sharedTokens) * price.write + o.sharedTokens * price.read) / M; // 何もせずに戻った時の費用
  const sent = Math.min(p.touches, Math.floor((PRESS + minutes * 60) / stepOf(ttl, o)));
  return { ...p, sent, cold, total: cold - p.gain + (sent && p.first + (sent - 1) * p.next) };
}

/** 測るのに使う額の見積もり。何もしない会話と延ばす会話を 1 つずつ作り、minutes の順に席を離れる。 */
export const budget = (x) =>
  (2 * x.tokens * (x.price.write + x.price.read)) / M + x.minutes.reduce((sum, minutes) => ((p) => sum + p.cold + p.total)(plan({ ...x, minutes })), 0);

const WORDS = "alpha bravo cedar delta ember flint grove heron inlet juniper kernel lagoon meadow nickel orchid pebble quartz raven saffron timber umber violet willow xenon yarrow zephyr".split(" ");
/** 作り物の文。毎回違う並びにして、ほかの会話のキャッシュに当たらないようにする。 */
function filler(chars) {
  let s = "";
  while (s.length < chars) s += `${WORDS[Math.floor(Math.random() * WORDS.length)]} `;
  return s;
}

const costOf = (list) => list.reduce((sum, u) => sum + u.cost, 0);

/**
 * 1 つのモデルで、何もしない会話と延ばす会話を同時に進めて比べる。
 * create(model) は会話を作る。limit(クレジット)に達したら、そこで止める。
 */
export async function measure({ create, model, minutes, tokens, limit, note = () => {}, sleep = (ms, signal) => pause(ms, undefined, { signal }), clock }) {
  let spent = 0;
  const failed = new AbortController(); // 片方が止まったら、もう片方も待たせない
  const talk = async (keep) => {
    const session = await create(model);
    const options = { ...DEFAULTS, safety: 0 }; // 損になる時も始めて、額を測る
    let touches = [];
    let turn = [];
    const control = createController({
      session, options, clock,
      enabled: () => false,
      gaps: () => [],
      ledger: { add: (x) => x.ev === "touch" && touches.push(x) },
      log: (message) => note({ model, keep, ev: "log", message }),
    });
    session.on((e) => {
      if (e.type === "assistant.usage") {
        const d = e.data;
        const u = { main: !d.interactionType || /^conversation-(agent|user)$/.test(d.interactionType), input: d.inputTokens ?? 0, read: d.cacheReadTokens ?? 0, write: d.cacheWriteTokens ?? 0, output: d.outputTokens ?? 0, cost: (d.copilotUsage?.totalNanoAiu ?? 0) / 1e9 };
        spent += u.cost;
        if (spent >= limit) control.extend(0);
        turn.push(u);
        note({ model, keep, ev: "usage", ...u, expires: d.cacheExpiresAt });
      }
      control.onEvent(e);
    });
    const say = async (prompt) => {
      if (spent >= limit) throw new Error(`費用が上限の ${limit.toFixed(1)} クレジットに達したので、止めました`);
      turn = [];
      await session.sendAndWait({ prompt }, 180_000);
      const main = turn.find((u) => u.main);
      if (!main) throw new Error("使用量が返って来ませんでした");
      return { ...main, cost: costOf(turn) };
    };
    try {
      // 1 回目で文字数とトークン数の比を測り、2 回目で狙いの長さに合わせる
      const half = filler((tokens - options.sharedTokens) * 2.5);
      const a = await say(ASK + half);
      await say(ASK + filler((tokens - a.input) * (half.length / Math.max(1, a.input - options.sharedTokens))));
      const rows = [];
      for (const m of minutes) {
        note({ model, keep, ev: "wait", minutes: m });
        touches = [];
        turn = [];
        if (keep) control.extend(m);
        await sleep((m + LATE) * 60_000, failed.signal);
        const waited = costOf(turn); // 待つ間の費用。CLI の本体が自分で延ばした分も入る
        const back = await say("Reply only: OK");
        rows.push({ minutes: m, touches: touches.length, hits: touches.filter((x) => x.hit).length, waited, back, total: waited + back.cost });
      }
      return rows;
    } finally {
      control.stop("done");
      await session.disconnect?.().catch(() => {});
    }
  };
  const [none, kept] = await Promise.all([talk(false), talk(true)]).catch((e) => {
    failed.abort();
    throw e;
  });
  return { model, spent, rows: none.map((n, i) => ({ minutes: n.minutes, none: n, kept: kept[i] })) };
}

const num = (x) => (x >= 10 ? x.toFixed(1) : x >= 1 ? x.toFixed(2) : x.toFixed(3));
const diff = (from, to) => `${Math.abs(100 * (1 - to / from)).toFixed(0)}% ${to <= from ? "減" : "増"}`;

export function estimateTable(models, minutes, tokens) {
  const cell = (x, m) => ((p) => (p.sent ? `${p.sent} 回、${num(p.cold)} → ${num(p.total)}(**${diff(p.cold, p.total)}**)` : "延ばさなくても残る"))(plan({ ...x, tokens, minutes: m }));
  return [
    `| モデル | ${minutes.map((m) => `${m} 分`).join(" | ")} | 始められる最長 |`,
    `| --- |${" --- |".repeat(minutes.length + 1)}`,
    ...models.map((x) => `| ${x.id} | ${minutes.map((m) => cell(x, m)).join(" | ")} | ${plan({ ...x, tokens, minutes: 0 }).longest} 分 |`),
  ].join("\n");
}

export const resultTable = (results) =>
  [
    "| モデル | 離れた時間 | 何もしない: 戻った時の読み / 書き | 計 | 延ばす: 回数(当たり) | 延ばす費用 | 戻った時の読み / 書き | 計 | 増減 |",
    `|${" --- |".repeat(9)}`,
    ...results.flatMap(({ model, rows }) =>
      rows.map((r) => `| ${model} | ${r.minutes} 分 | ${r.none.back.read} / ${r.none.back.write} | ${num(r.none.total)} | ${r.kept.touches}(${r.kept.hits}) | ${num(r.kept.waited)} | ${r.kept.back.read} / ${r.kept.back.write} | ${num(r.kept.total)} | **${diff(r.none.total, r.kept.total)}** |`),
    ),
  ].join("\n");

/** Copilot CLI の本体のフォルダ。CLI が自分で取り込んだもののうち、いちばん新しい版を使う。 */
function findCli() {
  const cache = process.platform === "win32" ? process.env.LOCALAPPDATA : process.platform === "darwin" ? join(homedir(), "Library/Caches") : process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  const root = join(cache, "copilot/pkg", `${process.platform}-${process.arch}`);
  const found = (existsSync(root) ? readdirSync(root) : []).filter((v) => existsSync(join(root, v, "copilot-sdk/index.js"))).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (!found.length) throw new Error("Copilot CLI の本体が見つかりません。--cli でフォルダ(copilot-sdk を含むもの)を指定してください");
  return join(root, found.at(-1));
}

/** ふだんの設定・記録・拡張を使わない、空の設定フォルダで CLI を動かす。 */
export async function openCli(cli = findCli(), extra = {}) {
  const { CopilotClient, RuntimeConnection } = await import(pathToFileURL(join(cli, "copilot-sdk/index.js")).href);
  const home = mkdtempSync(join(tmpdir(), "cache-break-"));
  const workingDirectory = join(home, "work");
  mkdirSync(workingDirectory);
  const client = new CopilotClient({ mode: "coding-agent", runtime: RuntimeConnection.forSpawnedStdio({ path: join(cli, "index.js"), baseDirectory: home }), ...extra });
  await client.start();
  return {
    client,
    create: (model, more = {}) => client.createSession({ model, workingDirectory, permissions: { onRequest: () => ({ kind: "reject" }) }, ...more }),
    close: async () => {
      await client.stop();
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    },
  };
}

async function main() {
  const { values: a } = parseArgs({ options: { model: { type: "string" }, minutes: { type: "string", default: "30,60" }, tokens: { type: "string", default: "60000" }, cli: { type: "string" }, yes: { type: "boolean", default: false } } });
  const minutes = a.minutes.split(",").map(Number);
  const tokens = Number(a.tokens);
  if (!minutes.every((m) => m > 0 && m <= 240)) throw new Error("--minutes は 1〜240 の数を、コンマで区切って指定してください");
  if (!(tokens >= 25_000 && tokens <= 900_000)) throw new Error("--tokens は 25000〜900000 で指定してください");
  const { client, create, close } = await openCli(a.cli && resolve(a.cli));
  try {
    const all = (await client.listModels()).map((m) => ({ id: m.id, ttl: ttlOfModel(m.id), price: priceOfModel(m.billing, tokens) })).filter((m) => m.ttl && m.price);
    const wanted = a.model?.split(",");
    const missing = wanted?.filter((id) => !all.some((m) => m.id === id)) ?? [];
    if (missing.length) throw new Error(`使えないか、寿命か単価が分からないモデルです: ${missing.join(", ")}`);
    const models = wanted ? all.filter((m) => wanted.includes(m.id)) : all;
    console.log(`文脈 ${tokens} トークンの会話で、離れた時間だけ延ばした時の見積もり(クレジット)\n\n${estimateTable(models, minutes, tokens)}\n`);
    if (!a.yes) return console.log("モデルは呼んでいません。実際に測るには --model と --yes を付けます(クレジットが減ります)。");
    if (!wanted) throw new Error("--yes には --model も要ります");
    const jobs = models.map((m) => ({ ...m, need: budget({ ...m, tokens, minutes }) }));
    const need = jobs.reduce((sum, j) => sum + j.need, 0);
    const q = (await client.rpc.account.getQuota({})).details?.snapshots?.premium_interactions;
    if (!q) throw new Error("残りの枠を確かめられないので、始めません");
    const left = q.isUnlimitedEntitlement ? Infinity : q.entitlementRequests - q.usedRequests;
    console.log(`測るのに使う見込み: ${jobs.map((j) => `${j.id} ${num(j.need)}`).join("、")}。計 ${num(need)} クレジット(残りの枠 ${left})`);
    if (left < need * 1.5) throw new Error("残りの枠が見込みの 1.5 倍に足りないので、始めません");
    const raw = join(tmpdir(), `cache-break-${Date.now()}.jsonl`);
    console.log(`約 ${minutes.reduce((x, m) => x + m + LATE, 3)} 分かかります。PC をスリープさせないでください。途中の値: ${raw}`);
    const t0 = Date.now();
    const note = (x) => appendFileSync(raw, `${JSON.stringify({ min: +((Date.now() - t0) / 60_000).toFixed(2), ...x })}\n`);
    const done = await Promise.allSettled(jobs.map((j) => measure({ create, model: j.id, minutes, tokens, limit: j.need * 1.5, note })));
    const ok = done.filter((r) => r.status === "fulfilled").map((r) => r.value);
    if (ok.length) console.log(`\n${resultTable(ok)}\n\n使った額: ${num(ok.reduce((sum, r) => sum + r.spent, 0))} クレジット`);
    done.forEach((r, i) => r.status === "rejected" && console.error(`${jobs[i].id}: ${r.reason?.message ?? r.reason}`));
    if (ok.length < jobs.length) process.exitCode = 1;
  } finally {
    await close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
