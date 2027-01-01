// 開いている会話に「決めた時間だけキャッシュを延ばす」合図を送る。ほかのツールのボタンなどから使う。
//   node extend.mjs 60                    60 分(30分、1h、1.5時間 でもよい)。0 で取りやめる
//   node extend.mjs 60 --session <ID>     その会話だけに送る。コンマで区切れば、いくつでもよい
// 合図は、記録の置き場所の extend.json に { "minutes": 60 } と書くこと。ツールから直接書いてもよい。
import { mkdirSync, readFileSync, realpathSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openLedger } from "./ledger.mjs";
import { describeTimed } from "./panel.mjs";

const POLL = 500; // 合図を見に行く間隔(ミリ秒)。これより短い間に次を書くと、前の合図は読まれない
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
export const validMinutes = (x) => typeof x === "number" && x >= 0 && x <= 1440;

/** 「60」「30分」「1h」「1.5 時間」を分にする。読めなければ null。 */
export function minutesOf(text = "") {
  const m = /^(\d+(?:\.\d+)?)\s*(m|min|分|h|時間)?$/.exec(text.normalize("NFKC").trim().toLowerCase());
  const minutes = m && Math.round(m[1] * (/^(h|時間)$/.test(m[2]) ? 60 : 1));
  return m && validMinutes(minutes) ? minutes : null;
}

/** 合図を見張り、届くたびに act({ minutes, session }) を呼ぶ。session は ID かその配列で、無ければすべての会話。始める前からあった合図は使わない。 */
export function watchRequests(file, act, watch = watchFile) {
  watch(file, { interval: POLL, persistent: false }, (stat, before) => {
    // 空なのは、消えたか、書いている途中。中身を書き終えた時に、もう一度呼ばれる。時刻が同じなら、属性などが変わっただけ
    if (!stat.size || (before.size && stat.mtimeMs === before.mtimeMs)) return;
    try {
      const { minutes, session } = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      if (validMinutes(minutes)) act({ minutes, session });
    } catch {} // 形の違うものは使わない
  });
  return () => unwatchFile(file);
}

/** 合図への返事を集める。PC が混んでいると遅れるので、1 つも無い間は待ち足す(最長で合計 4 秒)。遅れて届き始めたら、ほかの会話の分も、あと 1 回だけ待つ。 */
export async function collect(read, wait = pause) {
  await wait(POLL + 1000);
  let replies = read();
  for (let i = 0, late = !replies.size; i < 5 && late; i++) {
    late = !replies.size;
    await wait(POLL);
    replies = read();
  }
  return replies;
}

async function main([text, flag, ids]) {
  const minutes = minutesOf(text);
  const session = ids?.split(",");
  if (minutes === null || (flag !== undefined && (flag !== "--session" || !ids))) {
    console.error("使い方: node extend.mjs <時間(60、30分、1h など。0 で取りやめ)> [--session <ID>[,<ID>…]]");
    return 2;
  }
  const ledger = openLedger();
  const sent = Date.now() / 1000;
  mkdirSync(dirname(ledger.requests), { recursive: true });
  writeFileSync(ledger.requests, JSON.stringify({ minutes, session }) + "\n", "utf8");
  const replies = await collect(() => new Map(ledger.read().filter((x) => x.ev === "timed" && x.t >= sent && (session?.includes(x.session) ?? true)).map((x) => [x.session, x])));
  for (const x of replies.values()) {
    const { title, reason } = describeTimed(x);
    console.log(`${x.model ?? "(依頼の途中)"}: ${title}${reason && `(${reason})`}`);
  }
  if (!replies.size) console.log(minutes ? "延長できる会話がありません。最後の応答から、Claude は約 5 分、GPT は約 30 分たつと延長できません" : "取りやめる延長はありません");
  return [...replies.values()].some((x) => x.state !== "ended" || /not-needed|cancelled/.test(x.reason)) ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main(process.argv.slice(2));
