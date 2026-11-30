// snapshot.mjs —— 读取账号表与 usage.jsonl，推算每个账号的 24h 窗口。
//
// 单独一个模块，避免 server.mjs 与 index.mjs 互相 import 成环。
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { windowOf, isModel, CAP, SPAN, resetOf } from "./window.mjs";

const READ_LIMIT = 2 * SPAN;

// magpie 的配置目录：插件宿主以它为 cwd；可移植模式下就是 data 目录
export function configDirs() {
  const out = [];
  const explicit = String(process.env.MAGPIE_CONFIG_DIR || "").trim();
  if (explicit) out.push(explicit);
  out.push(process.cwd());
  const xdg = String(process.env.XDG_CONFIG_HOME || "").trim();
  if (xdg) out.push(join(xdg, "magpie"));
  out.push(join(homedir(), ".config", "magpie"));
  return [...new Set(out.filter(Boolean))];
}

export function firstFile(name) {
  for (const d of configDirs()) {
    const p = join(d, name);
    try {
      if (existsSync(p)) return p;
    } catch {}
  }
  return null;
}

// 账号表：只认 WorkBuddy 国内版（workbuddy / workbuddy#xxxxxx）
export function accounts() {
  const p = firstFile("plugin-auth.json");
  if (!p) return { file: null, list: [] };
  let doc;
  try {
    doc = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return { file: p, list: [] };
  }
  const list = [];
  for (const [key, entry] of Object.entries(doc || {})) {
    if (!/^workbuddy(#|$)/.test(key)) continue;
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "api" || entry.key) continue; // API key 账号不参与
    const name = typeof entry.accountId === "string" && entry.accountId ? entry.accountId : "";
    if (!name) continue;
    list.push({ key, name });
  }
  return { file: p, list };
}

// accountOrder 读 magpie 的 logins.json，取 WorkBuddy 账号的展示顺序。
// 那里 agent 为 "plugin:workbuddy" 的条目带 order（1 起），跟在供应商页拖动
// 账号的顺序一致；没有 order 的排在最后。
export function accountOrder() {
  const m = new Map();
  const p = firstFile("logins.json");
  if (!p) return m;
  let rows;
  try {
    rows = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return m;
  }
  if (!Array.isArray(rows)) return m;
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const agent = String(r.agent || "");
    // 插件化的 workbuddy 用 "plugin:workbuddy"；内置的用 "workbuddy"
    if (agent !== "plugin:workbuddy" && agent !== "workbuddy") continue;
    const user = typeof r.user === "string" ? r.user : "";
    if (!user) continue;
    const o = Number(r.order);
    if (!Number.isFinite(o) || o <= 0) continue;
    const prev = m.get(user);
    if (prev === undefined || o < prev) m.set(user, o);
  }
  return m;
}

export function readLedger() {  const p = firstFile("usage.jsonl");
  if (!p) return { file: null, rows: [] };
  const now = Date.now();
  const rows = [];
  let text;
  try {
    text = readFileSync(p, "utf8");
  } catch {
    return { file: p, rows: [] };
  }
  for (const line of text.split("\n")) {
    if (!line || line.indexOf("deepseek-v4.1-flash") < 0) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r.provider !== "workbuddy") continue;
    if (!isModel(r.model)) continue;
    const t = Date.parse(r.t);
    if (!Number.isFinite(t) || t < now - READ_LIMIT) continue;
    rows.push(r);
  }
  return { file: p, rows };
}

export function snapshot() {
  const acc = accounts();
  const led = readLedger();
  const now = Date.now();
  const order = accountOrder();

  const byName = new Map();
  for (const r of led.rows) {
    const k = r.providerAccount || "";
    if (!k) continue;
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(r);
  }

  const names = new Set(acc.list.map((a) => a.name));
  for (const k of byName.keys()) names.add(k);

  const out = [];
  for (const name of names) {
    const rows = byName.get(name) || [];
    const w = windowOf(rows, now);
    const entry = acc.list.find((a) => a.name === name);
    // 只算这个窗口里的：成功的、且时间落在窗口起止之间
    let credits = 0;
    let creditsKnown = false;
    if (w) {
      for (const r of rows) {
        if (Number(r.status) !== 200) continue;
        const t = Date.parse(r.t);
        if (!Number.isFinite(t) || t < w.start || t > w.end) continue;
        if (typeof r.credits === "number") {
          credits += r.credits;
          creditsKnown = true;
        }
      }
    }
    out.push({
      name,
      key: entry?.key || "",
      known: !!entry,
      order: order.get(name) ?? 9999,
      window: w
        ? {
            start: w.start,
            end: w.end,
            used: w.used,
            cap: w.cap,
            pct: w.pct,
            left: w.left,
            refused: w.refused,
            credits: creditsKnown ? Number(credits.toFixed(2)) : null,
          }
        : null,
      calls: rows.filter((r) => Number(r.status) === 200).length,
    });
  }
  // 顺序跟 magpie 供应商里的账号顺序（logins.json 的 order），没有的排在后面
  out.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));

  return { now, cap: CAP, accountsFile: acc.file, ledgerFile: led.file, accounts: out };
}

export { windowOf, isModel, resetOf, CAP, SPAN };
