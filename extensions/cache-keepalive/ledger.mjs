// 保温に使った額と、取り戻した額の記録。セッションをまたいで損失の上限を守るために使う。本文は書かない。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { copilotHome } from "./history.mjs";

export function openLedger(dir = join(copilotHome(), "cache-keepalive")) {
  const file = join(dir, "ledger.jsonl");
  const config = join(dir, "config.json");
  const read = () => {
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .flatMap((l) => {
        try {
          return l ? [JSON.parse(l)] : [];
        } catch {
          return [];
        }
      });
  };
  return {
    file,
    read,
    add(entry) {
      mkdirSync(dir, { recursive: true });
      appendFileSync(file, JSON.stringify(entry) + "\n", "utf8");
    },
    touches: () => read().filter((x) => x.ev === "touch"),
    summary(sinceSec = 0) {
      const s = { touches: 0, spent: 0, saved: 0, recovered: 0, misses: 0 };
      for (const x of read()) {
        if (x.t < sinceSec) continue;
        if (x.ev === "touch") {
          s.touches++;
          s.spent += x.cost;
          if (!x.hit) s.misses++;
        } else if (x.ev === "return" && x.saved > 0) {
          s.saved += x.saved;
          s.recovered++;
        }
      }
      return { ...s, net: s.saved - s.spent };
    },
    mode() {
      try {
        const { mode } = JSON.parse(readFileSync(config, "utf8"));
        return /^(auto|on|off)$/.test(mode) ? mode : "auto";
      } catch {
        return "auto";
      }
    },
    setMode(mode) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(config, JSON.stringify({ mode }, null, 2) + "\n", "utf8");
    },
  };
}
