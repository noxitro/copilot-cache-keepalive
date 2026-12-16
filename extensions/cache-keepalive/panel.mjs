// 設定画面(canvas)。状態を短い言葉にする関数と、127.0.0.1 だけで待ち受ける小さなサーバー。
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

export const MODES = ["auto", "on", "off"];

const hhmm = (ms) => new Date(ms).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });

// controller の status(英語の短い記録)を、利用者向けの「状態」と「理由」にする
const LIVE = [
  [/^next check/, (s) => ["保温できます", `次の判定は ${hhmm(s.next)}`]],
  [/would-not-pay/, () => ["今回は保温しません", "節約にならないため"]],
  [/loss-limit/, () => ["保温を止めています", "7 日間の損失が上限に達したため"]],
  [/few-turns/, () => ["今回は保温しません", "会話が始まったばかりのため"]],
  [/max-touches/, () => ["今回は保温しません", "待ち時間が長いため"]],
  [/did not hit/, () => ["保温を止めています", "キャッシュを延ばせなかったため"]],
  [/already expired/, () => ["今回は保温しません", "キャッシュの期限が切れたため"]],
  [/unknown for this model/, () => ["今回は保温しません", "このモデルは対象外のため"]],
  [/not warming: \S+ mode/, () => ["今回は保温しません", "対話モードではないため"]],
  [/^error|no usage/, () => ["今回は保温しません", "エラーが起きたため"]],
];

/** 画面の一番上に出す { title, reason }。reason は無ければ空。 */
export function describe({ mode, assessment: a, live }) {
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

/** state() は画面の状態を返す。setMode(mode) は設定を変える。URL の乱数を知らない要求は受けない。 */
export async function startPanel({ state, setMode, token = randomBytes(18).toString("base64url") }) {
  const prefix = `/${token}/`;
  let origin = "";
  const server = createServer(async (req, res) => {
    const send = (code, body = "", type = "text/plain") => res.writeHead(code, { ...HEADERS, "Content-Type": `${type}; charset=utf-8` }).end(body);
    try {
      if (`http://${req.headers.host}` !== origin || !req.url.startsWith(prefix)) return send(404);
      const path = req.url.slice(prefix.length);
      if (path === "state" && req.method === "GET") return send(200, JSON.stringify(state()), "application/json");
      if (path === "mode" && req.method === "POST") {
        // ほかのページからの送信は断る
        if (req.headers.origin !== origin || req.headers["content-type"] !== "application/json") return send(403);
        let body = "";
        for await (const chunk of req) if ((body += chunk).length > 200) return send(413);
        let mode;
        try {
          mode = JSON.parse(body).mode;
        } catch {}
        if (!MODES.includes(mode)) return send(400);
        if (state().locked) return send(409);
        setMode(mode);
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
