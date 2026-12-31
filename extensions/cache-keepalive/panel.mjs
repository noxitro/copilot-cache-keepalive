// 設定画面(canvas)。状態を短い言葉にする関数と、127.0.0.1 だけで待ち受ける小さなサーバー。
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

export const MODES = ["auto", "on", "off"];

const hhmm = (ms) => new Date(ms).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });

// controller の status(英語の短い記録)を、利用者向けの「状態」と「理由」にする
const LIVE = [
  [/^next check/, (s) => ["保温できます", s.next ? `次の判定は ${hhmm(s.next)}` : "いま保温しています"]],
  [/would-not-pay/, () => ["今回は保温しません", "節約にならないため"]],
  [/loss-limit/, () => ["保温を止めています", "7 日間の損失が上限に達したため"]],
  [/few-turns/, () => ["今回は保温しません", "会話が始まったばかりのため"]],
  [/max-touches/, () => ["今回は保温しません", "待ち時間が長いため"]],
  [/did not hit/, () => ["保温を止めています", "キャッシュを延ばせなかったため"]],
  [/went on/, () => ["保温を止めています", "一言への返事だけで終わらなかったため"]],
  [/already expired/, () => ["今回は保温しません", "キャッシュの期限が切れたため"]],
  [/unknown for this model/, () => ["今回は保温しません", "このモデルは対象外のため"]],
  [/not warming: \S+ mode/, () => ["今回は保温しません", "対話モードではないため"]],
  [/no usage/, () => ["保温を止めています", "一言への返事が届く前に止まったため"]],
  [/^error/, () => ["今回は保温しません", "エラーが起きたため"]],
  [/model_change/, () => ["今回は保温しません", "モデルを変えたため"]],
  [/compaction/, () => ["今回は保温しません", "会話を圧縮したため"]],
  [/message pending/, () => ["今回は保温しません", "次の依頼が待っているため"]],
];

/** 時間を決めた延長の様子を { title, reason } にする。画面、会話の中の知らせ、extend.mjs で同じ言葉を使う。 */
export function describeTimed(t) {
  const until = hhmm(t.until);
  if (t.state === "pending") return { title: `${until} まで延長します`, reason: "今の依頼が終わったら始めます" };
  if (t.state === "running") return { title: `${until} まで延長しています`, reason: `約 ${(t.plan.gain - t.plan.cost).toFixed(1)} クレジットの節約の見込み` };
  if (/done/.test(t.reason)) return { title: "延長を終えました", reason: `${until} を過ぎたため` };
  if (/cancelled/.test(t.reason)) return { title: "延長を取りやめました", reason: "" };
  if (/not-needed/.test(t.reason)) return { title: "延長は要りません", reason: `${until} まで、そのまま残るため` };
  const title = "延長していません";
  if (/no-turn/.test(t.reason)) return { title, reason: "残っているキャッシュが無いため" };
  if (/would-not-pay/.test(t.reason) && t.plan?.longest) return { title, reason: `得になるのは ${t.plan.longest} 分までのため` };
  return { title, reason: LIVE.find(([re]) => re.test(t.reason))?.[1](t)[1] ?? "エラーが起きたため" };
}

/** 画面の一番上に出す { title, reason }。reason は無ければ空。 */
export function describe({ mode, assessment: a, live }) {
  if (live.timed) {
    const { title, reason } = describeTimed(live.timed);
    return { title, reason: live.timed.state === "running" ? `${reason}。PC がスリープすると止まります` : reason };
  }
  if (mode === "off") return { title: "保温はオフです", reason: "" };
  if (mode === "auto" && !a.evidence) {
    const reason = a.error && !/not found/.test(a.error)
      ? "使用記録を読めないため"
      : a.eligible < a.minEvidence
        ? `記録が足りないため(${a.eligible} / ${a.minEvidence} 件)`
        : a.net <= 0
          ? "節約にならない見込みのため"
          : `赤字の可能性が ${Math.round(a.risk * 100)}% あるため`;
    return { title: "保温を見送っています", reason };
  }
  const hit = LIVE.find(([re]) => re.test(live.status));
  const [title, reason] = hit ? hit[1](live) : ["保温できます", ""];
  return { title, reason };
}

const HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'",
};
const FILES = {
  "": ["index.html", "text/html"],
  "style.css": ["style.css", "text/css"],
  "app.js": ["app.js", "text/javascript"],
};

/**
 * state() は画面の状態を返す。setMode(mode) は設定を変え、extend(minutes) は決めた時間だけ延ばす(0 で取りやめ)。
 * URL の乱数を知らない要求は受けない。
 */
export async function startPanel({ state, setMode, extend, token = randomBytes(18).toString("base64url") }) {
  const prefix = `/${token}/`;
  let origin = "";
  const server = createServer(async (req, res) => {
    const send = (code, body = "", type = "text/plain") => res.writeHead(code, { ...HEADERS, "Content-Type": `${type}; charset=utf-8` }).end(body);
    try {
      if (`http://${req.headers.host}` !== origin || !req.url.startsWith(prefix)) return send(404);
      const path = req.url.slice(prefix.length);
      if (path === "state" && req.method === "GET") return send(200, JSON.stringify(state()), "application/json");
      if ((path === "mode" || path === "extend") && req.method === "POST") {
        // ほかのページからの送信は断る
        if (req.headers.origin !== origin || req.headers["content-type"] !== "application/json") return send(403);
        let body = "";
        for await (const chunk of req) if ((body += chunk).length > 200) return send(413);
        let value;
        try {
          value = JSON.parse(body)[path === "mode" ? "mode" : "minutes"];
        } catch {}
        if (path === "mode" ? !MODES.includes(value) : ![0, 30, 60].includes(value)) return send(400);
        if (state()[path === "mode" ? "locked" : "extendLocked"]) return send(409);
        (path === "mode" ? setMode : extend)(value);
        return send(200, JSON.stringify(state()), "application/json");
      }
      if (req.method !== "GET" || !Object.hasOwn(FILES, path)) return send(404);
      const [file, type] = FILES[path];
      send(200, await readFile(new URL(`./ui/${file}`, import.meta.url)), type);
    } catch {
      if (!res.headersSent) send(500);
    }
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  server.unref();
  origin = `http://127.0.0.1:${server.address().port}`;
  return { url: origin + prefix, close: () => server.close() };
}
