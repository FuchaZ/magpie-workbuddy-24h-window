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
//
// magpie 供应商页的顺序由两样东西共同决定：
//   1. `first: true` —— 用户在「设为首选」里点中的那个账号，永远排最前，
//      页面上带「首选」徽章；
//   2. `order`（1 起）—— 其余账号按这个字段排，跟在供应商页拖动账号的顺序一致。
// 只看 order 会漏掉首选：被设为首选的账号 order 未必是 1，于是本页的顺序
// 会与供应商页错位（截图里 @ 在供应商页排第一、本页排第二就是这个原因）。
//
// 返回 Map<账号名, { order, first }>；order 为 null 表示没有该字段（排最后）。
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

  // 分两轮：先收内置的 "workbuddy"，再让插件化的 "plugin:workbuddy" 覆盖。
  // 同一账号名可能两条都在（见 logins.json 里浮槎.Z 的记录），插件条目才是
  // 当前生效的那个，用它的 order / first。
  for (const wantPlugin of [false, true]) {
    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      const agent = String(r.agent || "");
      const isPlugin = agent === "plugin:workbuddy";
      if (isPlugin !== wantPlugin) continue;
      if (!isPlugin && agent !== "workbuddy") continue;

      const user = typeof r.user === "string" ? r.user : "";
      if (!user) continue;

      const o = Number(r.order);
      const order = Number.isFinite(o) && o > 0 ? o : null;
      const first = r.first === true;

      // 插件轮直接覆盖；内置轮只在该账号还没有任何记录时写入
      if (wantPlugin || !m.has(user)) m.set(user, { order, first });
    }
  }
  return m;
}

// 账本行的统一解析与过滤。
//
// 抽出来是给 verify.mjs 共用的：那边原先自己抄了一份同样的过滤链，两边的
// 时间窗一个写字面量 `2 * 24 * 3600 * 1000`、一个写 `READ_LIMIT = 2 * SPAN`，
// 改 SPAN 时只有一边会跟着动，核对结果就会悄悄分歧。
//
// 返回 null 表示「这行与我们无关」，调用方直接跳过。
export function parseLedgerLine(line, now = Date.now(), limit = READ_LIMIT) {
  if (!line || line.indexOf("deepseek-v4.1-flash") < 0) return null;
  let r;
  try {
    r = JSON.parse(line);
  } catch {
    return null;
  }
  if (r.provider !== "workbuddy") return null;
  if (!isModel(r.model)) return null;
  const t = Date.parse(r.t);
  if (!Number.isFinite(t) || t < now - limit) return null;
  return r;
}

export function readLedger() {
  const p = firstFile("usage.jsonl");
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
    const r = parseLedgerLine(line, now);
    if (r) rows.push(r);
  }
  return { file: p, rows };
}

// 一个窗口内的成功请求。窗口是**左闭右开** [start, end)。
//
// 「右开」不是随手选的：windowOf 的语义就是「窗口撑到 end 就翻篇」，所以
// 正好落在 end 上的那条请求属于下一个窗口。此前 verify.mjs 用 `t <= end`、
// snapshot.mjs 用 `t < end`，同一条用量在两处会得出相反的结论（一处算进
// credits、一处不算）。
export function rowsInWindow(rows, w) {
  if (!w) return [];
  return rows.filter((r) => {
    if (Number(r.status) !== 200) return false;
    const t = Date.parse(r.t);
    return Number.isFinite(t) && t >= w.start && t < w.end;
  });
}

export function snapshot() {
  const acc = accounts();
  const led = readLedger();
  const now = Date.now();
  const rank = accountOrder();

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
    const meta = rank.get(name);
    // 只算这个窗口里的：成功的、且时间落在窗口 [start, end) 之内。
    // ended 的窗口表示「上一次已重置、还没开始用」，没有当前窗口的积分可算。
    let credits = 0;
    let creditsKnown = false;
    const inWin = w && !w.ended ? rowsInWindow(rows, w) : [];
    for (const r of inWin) {
      if (typeof r.credits === "number") {
        credits += r.credits;
        creditsKnown = true;
      }
    }
    out.push({
      name,
      key: entry?.key || "",
      known: !!entry,
      order: meta?.order ?? 9999,
      first: !!meta?.first,
      window: w
        ? {
            start: w.start,
            end: w.end,
            used: w.used,
            cap: w.cap,
            pct: w.pct,
            left: w.left,
            refused: w.refused,
            ended: !!w.ended,
            credits: creditsKnown ? Number(credits.toFixed(2)) : null,
          }
        : null,
      // calls 也只数当前窗口里的成功请求。此前统计的是「账本里全部 200」，
      // 会把上一窗口的调用也带上（账本窗口是 48 小时，够装下两个窗口）。
      calls: inWin.length,
    });
  }
  // 与 magpie 供应商页保持同一顺序：首选（first）永远排最前，其余按 order，
  // 都没有的（例如只在账本里出现、登录表里查不到的）排最后，最后用名称兜底
  // 保证顺序稳定。
  const rankOf = (a) => (a.first ? 0 : 1);
  out.sort(
    (a, b) => rankOf(a) - rankOf(b) || a.order - b.order || a.name.localeCompare(b.name),
  );

  return { now, cap: CAP, accountsFile: acc.file, ledgerFile: led.file, accounts: out };
}

export { windowOf, isModel, resetOf, CAP, SPAN };