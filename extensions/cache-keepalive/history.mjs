// Copilot CLI が手元に残す使用記録(session-store.db)を読み取り専用で開き、待機の一覧にする。
// この記録の形式は公開された仕様ではない。読めない時は空を返し、判定は初期値だけで行う。
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";

export const copilotHome = () => process.env.COPILOT_HOME || join(homedir(), ".copilot");

/** token_details_json(種類ごとの単価)から、クレジット / 100 万トークンを取り出す。 */
export function priceOf(details) {
  if (!Array.isArray(details)) return null;
  const of = (type) => {
    const d = details.find((x) => x.tokenType === type);
    return d && d.batchSize > 0 ? ((d.costPerBatch / 1e9) * 1e6) / d.batchSize : undefined;
  };
  const input = of("input");
  const read = of("cache_read");
  const output = of("output");
  if (!(read > 0) || !(output > 0)) return null;
  const write = of("cache_write") ?? input; // 書き込みの単価が無いモデルは、入力の単価で読み直しになる
  return write > read ? { read, write, output } : null;
}

// 記録には寿命の欄が無いので、実測で確かめた系統だけ決め打ちにする。ほかは対象外(寿命が分からない)。
export const ttlOfModel = (model) => (/^claude/.test(model) ? 300 : /^(gpt|mai)-/.test(model) ? 1800 : null);

/**
 * 保温の呼び出し自体も使用記録に「利用者の依頼」として載る。台帳と突き合わせて除き、
 * 次の行に warmed の印を付ける(残すと、待機の長さが実際より短く見える)。
 */
export function dropTouches(rows, touches) {
  const bySession = new Map();
  for (const x of touches) (bySession.get(x.session) ?? bySession.set(x.session, []).get(x.session)).push(x.t);
  const out = [];
  let warmed = null;
  for (const r of rows) {
    const t = Date.parse(r.created_at) / 1000;
    if (bySession.get(r.session_id)?.some((x) => Math.abs(x - t) < 3)) {
      warmed = r.session_id;
      continue;
    }
    out.push(warmed === r.session_id ? { ...r, warmed: true } : r);
    warmed = null;
  }
  return out;
}

// 終わっていない待機は、これだけ経つまで「戻らなかった」と数えない(replay.mjs の knownAt と同じ長さ)
const OPEN_WAIT = 86400;

export function toEpisodes(rows, now = Date.now() / 1000) {
  const bySession = new Map();
  for (const r of rows) (bySession.get(r.session_id) ?? bySession.set(r.session_id, []).get(r.session_id)).push(r);
  const out = [];
  let credits = 0;
  for (const list of bySession.values()) {
    let userTurns = 0;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      const b = list[i + 1];
      credits += (a.total_nano_aiu ?? 0) / 1e9;
      if (a.initiator === "user") userTurns++;
      if (b && b.initiator !== "user") continue; // ターンの途中。拡張からは触れない
      const ttl = ttlOfModel(a.model);
      let details = null;
      try {
        details = JSON.parse(a.token_details_json ?? "null");
      } catch {}
      const price = priceOf(details);
      if (!ttl || !price) continue;
      const end = Date.parse(a.created_at) / 1000;
      if (!b && now - end < OPEN_WAIT) continue; // まだ待機中かもしれない。並行して開いている会話など
      const prefix = (a.input_tokens ?? 0) + (a.output_tokens ?? 0);
      out.push({
        session: a.session_id,
        t: end,
        gap: b ? Math.max(0, Date.parse(b.created_at) / 1000 - (b.duration_ms ?? 0) / 1000 - end) : null,
        ttl,
        prefix,
        tail: a.output_tokens ?? 0,
        price,
        userTurns,
        sameModel: !b || b.model === a.model,
        // 間に保温があれば、戻った時の読み込み量は「保温が無かったら」の値ではない
        lost: b && !b.warmed ? Math.max(0, prefix - (b.cache_read_tokens ?? 0)) : undefined,
        model: a.model,
      });
    }
  }
  return { episodes: out, credits };
}

export async function loadHistory({ days = 90, home = copilotHome(), touches = [] } = {}) {
  const file = join(home, "session-store.db");
  if (!existsSync(file)) return { episodes: [], credits: 0, error: "session-store.db not found" };
  let db;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(file, { readOnly: true });
    const since = new Date(Date.now() - days * 86400e3).toISOString();
    const rows = db
      .prepare(
        `select session_id, model, input_tokens, output_tokens, cache_read_tokens, duration_ms, initiator, created_at,
                total_nano_aiu, token_details_json
         from assistant_usage_events
         where agent_id is null and total_nano_aiu is not null and created_at >= ?
         order by session_id, created_at, id`,
      )
      .all(since);
    return toEpisodes(dropTouches(rows, touches));
  } catch (e) {
    return { episodes: [], credits: 0, error: String(e?.message ?? e) };
  } finally {
    db?.close();
  }
}
