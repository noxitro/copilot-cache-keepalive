const $ = (id) => document.getElementById(id);
const main = document.querySelector("main");
const modes = $("modes");
let saving = false;
let saveError = "";

// 同じ文は書き直さない(読み上げが繰り返されるため)
const put = (id, text) => {
  if ($(id).textContent !== text) $(id).textContent = text;
};
const message = (text, error = false) => {
  $("message").toggleAttribute("data-error", error);
  put("message", text);
};
const number = new Intl.NumberFormat("ja-JP", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const credits = (net) => {
  const n = number.format(Math.abs(net));
  return n === "0.0" ? "増減なし" : `${n} クレジット${net > 0 ? "節約" : "増加"}`;
};

function render(s) {
  put("title", s.title);
  put("reason", s.reason);
  for (const radio of modes.querySelectorAll("input")) radio.checked = radio.value === s.mode;
  modes.disabled = s.locked;
  message(s.locked ? "環境変数 COPILOT_CACHE_KEEPALIVE で固定されています" : saveError, !s.locked && saveError !== "");
  put("estimate", s.estimate ? `${credits(s.estimate.net)}(${number.format(Math.abs(s.estimate.percent))}%)` : "記録なし");
  put("actual", s.actual.touches ? `${credits(s.actual.net)}(${s.actual.touches.toLocaleString("ja-JP")} 回)` : "まだありません");
  main.hidden = false;
}

async function load() {
  if (saving) return;
  try {
    const r = await fetch("state");
    if (!r.ok) throw new Error();
    const s = await r.json();
    if (!saving) render(s);
  } catch {
    modes.disabled = true;
    message("接続が切れました。画面を開き直してください", true);
    main.hidden = false;
  }
}

modes.addEventListener("change", async (e) => {
  saving = true;
  saveError = "";
  try {
    const r = await fetch("mode", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: e.target.value }) });
    if (!r.ok) throw new Error();
    render(await r.json());
    saving = false;
  } catch {
    saving = false;
    saveError = "保存できませんでした。もう一度選んでください";
    await load();
  }
});

load();
setInterval(() => document.hidden || load(), 5000);
document.addEventListener("visibilitychange", () => document.hidden || load());
