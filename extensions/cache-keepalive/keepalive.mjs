// 時間を決めた延長を、ほかの拡張に取り込むための入り口。このフォルダごとコピーして、このファイルだけを読み込む。
//   const session = await joinSession({ … });
//   const keepalive = attachKeepalive(session, { onChange: (state) => … });
//   keepalive.extend(60);   今から 60 分延ばす。0 で取りやめる。得にならない時は始めない
//   keepalive.state();      今の様子 { active, title, reason, until, result }
// 使い方の見本は extension.mjs(この plugin の設定画面)。
import { createController } from "./controller.mjs";
import { openLedger } from "./ledger.mjs";
import { describeTimed } from "./panel.mjs";

/**
 * onChange(state, result) は、延長の様子が変わった時と、戻って来て収支が決まった時(その時だけ result がある)に呼ぶ。
 * dir は記録の置き場所。enabled と gaps は見込みによる保温のためのもので、渡さなければ、頼まれた延長だけをする。
 */
export function attachKeepalive(session, { onChange = () => {}, dir, ledger = openLedger(dir), enabled = () => false, gaps = () => [], log = () => {} } = {}) {
  const sum = ({ touches, spent, saved }) => ({ touches, spent, saved, net: saved - spent });
  const state = () => {
    const { timed } = controller.status();
    const active = /pending|running/.test(timed?.state);
    const back = ledger.read().findLast((x) => x.ev === "return" && x.timed && x.session === session.sessionId); // この会話を延ばして、戻って来た時の収支
    return { active, ...(timed ? describeTimed(timed) : { title: "", reason: "" }), until: active ? timed.until : null, result: back ? sum(back) : null };
  };
  const controller = createController({
    session,
    ledger,
    enabled,
    gaps,
    log,
    onTimed(timed, back) {
      if (!back) ledger.add({ ev: "timed", t: Date.now() / 1000, session: session.sessionId, model: controller.status().last?.model, ...timed });
      onChange(state(), back && sum(back));
    },
  });
  session.on((e) => controller.onEvent(e));
  return {
    extend(minutes) {
      controller.extend(minutes);
      return state();
    },
    state,
    controller,
  };
}
