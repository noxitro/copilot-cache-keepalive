// GitHub Copilot CLI の拡張。待機中のプロンプトキャッシュを、元が取れる見込みの時だけ保温する。
//   /cache-keepalive          設定画面(canvas)を開く。今の状態と、これまでの収支も出す
//   /cache-keepalive 60       この会話のキャッシュを、今から 60 分だけ延ばす(30分、1h などでもよい)。stop で取りやめる
//   /cache-keepalive scan     手元の過去の記録で、保温していたらいくら増減したかを数える(モデルは呼ばない)
//   /cache-keepalive auto     過去の記録で黒字と言える時だけ保温する(既定)
//   /cache-keepalive on|off   記録によらず保温する / 一切しない
import { createController } from "./controller.mjs";
import { minutesOf, watchRequests } from "./extend.mjs";
import { loadHistory } from "./history.mjs";
import { openLedger } from "./ledger.mjs";
import { describe, describeTimed, startPanel } from "./panel.mjs";
import { DEFAULTS } from "./policy.mjs";
import { lossProbability, replay } from "./replay.mjs";

const { joinSession, createCanvas } = await import("@microsoft/copilot-sdk/extension").catch(() => import("@github/copilot-sdk/extension"));

const MIN_EVIDENCE = 20; // これだけの待機(期限の近くまで続いたもの)を見るまでは、保温せずに記録だけ見る
const MAX_RISK = 0.1; // 赤字になる確率の見積もりがこれ以上なら、auto では保温しない
const ledger = openLedger();
let history, past, risk, evidence;
async function assess() {
  history = await loadHistory({ touches: ledger.touches() });
  past = replay(history.episodes);
  risk = lossProbability(past.each);
  evidence = past.eligible >= MIN_EVIDENCE && past.net > 0 && risk < MAX_RISK;
}
await assess();
const gapsByTtl = new Map();
for (const e of history.episodes)
  if (e.userTurns >= DEFAULTS.minUserTurns) (gapsByTtl.get(e.ttl) ?? gapsByTtl.set(e.ttl, []).get(e.ttl)).push(e.gap);
const gaps = (ttl) => gapsByTtl.get(ttl) ?? gapsByTtl.set(ttl, []).get(ttl);

const env = process.env.COPILOT_CACHE_KEEPALIVE; // on / off / auto。設定より優先
const forced = /^(on|off|auto)$/.test(env ?? "") ? env : null;
const currentMode = () => forced ?? ledger.mode(); // 毎回読む。ほかのセッションや画面で変えた設定にも従う
const enabled = () => currentMode() === "on" || (currentMode() === "auto" && evidence);
const setMode = (mode) => {
  ledger.setMode(mode);
  if (mode === "off") controller?.extend(0); // 動いている延長も取りやめる
  else controller?.refresh();
};
let spoken = false; // 延長の様子を会話にも知らせるか。コマンドで頼まれた時だけ。画面のボタンと合図は、それぞれの側で分かる
const extend = (minutes, aloud = false) => {
  spoken = aloud;
  controller?.extend(minutes);
};
const extending = () => /pending|running/.test(controller?.status().timed?.state);

const n = (x) => x.toFixed(2);
const say = (text, level = "info") => void session.log(text, { level, ephemeral: true }).catch(() => {});
const line = ({ title, reason }) => title + (reason && `(${reason})`);

// 時間を決めた延長の様子が変わった時と、戻って来て収支が決まった時に知らせる
function onTimed(timed, result) {
  if (!result) ledger.add({ ev: "timed", t: Date.now() / 1000, session: session.sessionId, model: controller.status().last?.model, ...timed });
  if (!spoken) return;
  if (result) return say(`延長の結果: ${result.touches} 回の送信に ${n(result.spent)} クレジット使い、${n(result.saved)} クレジットの書き直しを防ぎました`);
  const running = timed.state === "running" ? `。送信は最大 ${timed.plan.touches} 回、${n(timed.plan.cost)} クレジット。PC がスリープすると止まります` : "";
  say(line(describeTimed(timed)) + running, timed.state === "ended" && !/done|cancelled|not-needed/.test(timed.reason) ? "warning" : "info");
}
const scanText = () =>
  history.error
    ? `過去の記録を読めません: ${history.error}`
    : [
        `直近 90 日の記録: ${n(history.credits)} クレジット、待機 ${past.episodes} 件(期限の近くまで続いたもの ${past.eligible} 件)`,
        `保温していた場合: 送信 ${past.touches} 回で ${n(past.spent)} 使い、${past.recovered} 回の冷えを避けて ${n(past.saved)} 取り戻す`,
        `差し引き: ${past.net >= 0 ? "" : "+"}${n(-past.net)} クレジット${history.credits > 0 ? `(総額の ${((-100 * past.net) / history.credits).toFixed(2)}%)` : ""}。負の値が節約`,
        `赤字になる確率の見積もり: ${(risk * 100).toFixed(0)}%`,
        past.eligible < MIN_EVIDENCE ? `判定: 記録が足りない(${MIN_EVIDENCE} 件から判断)。auto では保温しません` : evidence ? "判定: 黒字。auto では保温します" : past.net > 0 ? "判定: 黒字に見えるが、偶然と区別できない。auto では保温しません" : "判定: 赤字。auto では保温しません",
        "各時点より前の記録だけで判定した計算値です。件数が少ないと大きくぶれます。",
      ].join("\n");

function statusText(c) {
  const s = c.status();
  const l = ledger.summary();
  const mode = currentMode();
  return [
    `モード: ${mode}${mode === "auto" ? (evidence ? "(過去の記録で黒字なので有効)" : "(過去の記録で黒字を確かめられないので待機)") : ""}`,
    `このセッション: ${s.status}${s.last ? ` / ${s.last.model}、文脈 ${s.last.prefix}、寿命 ${s.last.ttl} 秒` : ""}`,
    ...(s.timed ? [`時間を決めた延長: ${line(describeTimed(s.timed))}`] : []),
    `これまでの実績: 送信 ${l.touches} 回(外れ ${l.misses})、使った額 ${n(l.spent)}、取り戻した額 ${n(l.saved)}、差し引き ${n(l.net)} クレジット`,
  ].join("\n");
}

// 設定画面。エージェントが呼べる操作(actions)は付けない
const CANVAS = "cache-keepalive";
const panelState = () => {
  const live = controller?.status() ?? { status: "" }; // 開き直しの時は、つなぎ終わる前に呼ばれることがある
  const mode = currentMode();
  const assessment = { evidence, error: history.error, eligible: past.eligible, minEvidence: MIN_EVIDENCE, net: past.net, risk };
  const l = ledger.summary();
  const back = ledger.read().findLast((x) => x.ev === "return" && x.timed && x.session === session.sessionId); // この会話を延ばして、戻って来た時の収支
  return {
    mode,
    locked: Boolean(forced),
    extending: extending(),
    extendLocked: forced === "off",
    ...describe({ mode, assessment, live }),
    estimate: history.credits > 0 ? { net: past.net, percent: (100 * past.net) / history.credits } : null,
    extended: back ? { touches: back.touches, net: back.saved - back.spent } : null,
    actual: { touches: l.touches, net: l.net },
  };
};
let panel;
const canvas = createCanvas?.({
  id: CANVAS,
  displayName: "キャッシュの保温",
  description: "Settings for cache-keepalive.",
  open: async () => {
    await assess();
    controller?.refresh();
    panel ??= startPanel({ state: panelState, setMode, extend }).catch((e) => {
      panel = null;
      throw e;
    });
    return { title: "キャッシュの保温", url: (await panel).url };
  },
});
async function openPanel() {
  if (!hasCanvas || !session.capabilities?.ui?.canvases) return;
  await session.rpc.canvas.open({ canvasId: CANVAS, instanceId: CANVAS, input: {} });
}

let controller;
const options = {
  commands: [
    {
      name: "cache-keepalive",
      description: "設定画面を開く。[30分|1時間|stop] — 席を外す間だけキャッシュを延ばす。[status|scan|auto|on|off] — 保温の状態と設定。scan は過去の記録で損得を数える(モデルは呼ばない)",
      handler: async (ctx) => {
        const arg = (ctx.args ?? "").trim().toLowerCase();
        const minutes = arg === "stop" ? 0 : minutesOf(arg);
        if (minutes !== null) {
          if (minutes && forced === "off") return say("環境変数 COPILOT_CACHE_KEEPALIVE で off に固定されているので、延長できません", "warning");
          if (!minutes && !extending()) return say("動いている延長はありません");
          return extend(minutes, true); // 結果は onTimed が知らせる
        }
        if (/^(auto|on|off)$/.test(arg)) {
          if (forced) return void (await session.log("環境変数 COPILOT_CACHE_KEEPALIVE で固定されているので、変えられません", { level: "warning", ephemeral: true }));
          setMode(arg);
        } else if (!arg) {
          await openPanel().catch((e) => session.log(`設定画面を開けませんでした: ${e?.message ?? e}`, { level: "warning", ephemeral: true }));
        } else if (arg !== "scan" && arg !== "status") {
          return void (await session.log("使い方: /cache-keepalive [30分|1時間|stop|status|scan|auto|on|off]", { level: "warning", ephemeral: true }));
        }
        await session.log(arg === "scan" ? scanText() : statusText(controller), { ephemeral: true });
      },
    },
  ],
};
// canvas を受けない版では、コマンドだけでつなぐ
let hasCanvas = Boolean(canvas);
const session = await (canvas ? joinSession({ ...options, canvases: { definitions: [canvas] } }).catch(() => ((hasCanvas = false), joinSession(options))) : joinSession(options));
controller = createController({ session, ledger, enabled, gaps, onTimed, log: (m) => say(m, "warning") });
session.on((e) => controller.onEvent(e));
// ほかのツールのボタンなどからの合図。キャッシュが残っていない会話は、何もしない
watchRequests(ledger.requests, ({ minutes, session: ids }) => {
  if (forced === "off" || ((ids ?? null) !== null && ![ids].flat().includes(session.sessionId))) return;
  if (minutes ? controller.extendable() : extending()) extend(minutes);
});
