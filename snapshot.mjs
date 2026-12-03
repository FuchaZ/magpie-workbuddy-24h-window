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

// 额度走势的采样点上限。账本 48 小时能装下上千条请求，全塞进 data.js 会让
// 页面每 30 秒重载的脚本体积暴涨（实测每窗 1500+ 条）。抽到 ~60 个点，
// 折线看起来仍然平滑，脚本却小一个数量级。
const SERIES_MAX = 60;

// 一个账号的历史额度走势：把窗口内的成功请求按时间累计成折线。
//
// 只算 deepseek-v4.1-flash（readLedger 已经按 isModel 过滤过），这是页面
// 「只做 DeepSeek」的口径来源 —— 别的模型不进这条线。
//
// 关键取舍：
//   - 第一个点放在窗口起点：windowOf 的窗口起点本来就是「窗口内第一条成功
//     请求」，所以这个点通常与第一条请求同一时刻、合并成它的累计值；
//     只有当起点早于第一条请求时才会看到 used=0 的起点。
//   - 只累计 token（in + cache_read + out，与 windowOf 同一口径）：
//     credits 在部分账本行里缺失，混进来会让曲线出现假的平台期。
//   - 抽稀用「等步长取点 + 必留最后一个点」：等步长保证形状不变形，
//     必留末点保证曲线终点等于卡片上的当前值。
//   - **已重置（ended）不画折线**：那个窗口已经没有进行中的用量，卡片上
//     「已用 token」是 0，再画一条涨到 5000 万的曲线会自相矛盾（上一轮遗留
//     的问题正是这个）。返回 null 让页面显示「本窗口已重置，无走势」。
export function seriesOf(rows, w, now = Date.now()) {
  if (!w) return null;
  // 已重置：用过的量属于上一个窗口，不属于「当前」这个已经翻篇的窗口
  if (w.ended) return null;
  const start = w.start;
  // 窗口的完整跨度是 [start, w.end)：横轴要按「整个窗口」画，右侧那段
  // 未来还没走完的部分才有意义（官方页面也是这么画的）。
  // 采样只取到 now：未来的数据本就不存在。
  const winEnd = w.end > start ? w.end : start + 1;
  const dataEnd = Math.min(winEnd, now);
  if (!(dataEnd > start)) {
    return { start, end: winEnd, points: [{ t: start, used: 0, pct: 0 }] };
  }

  const hits = (Array.isArray(rows) ? rows : [])
    .filter((r) => Number(r.status) === 200)
    .map((r) => ({
      t: Date.parse(r.t),
      v: (Number(r.in) || 0) + (Number(r.cache_read) || 0) + (Number(r.out) || 0),
      // 积分按行取；缺失的记 null 而不是 0 —— 补 0 会让「用了多少积分」
      // 凭空变小，看起来像少花了钱。实测当前账本 5241 行全有该字段。
      c: typeof r.credits === "number" ? r.credits : null,
    }))
    .filter((x) => Number.isFinite(x.t) && x.t >= start && x.t <= dataEnd)
    .sort((a, b) => a.t - b.t);

  const cap = w.cap || CAP;
  // credits：累计积分。null 表示「这段时间里一行都没有积分字段」，
  // 页面据此显示「—」而不是 0。
  const points = [{ t: start, used: 0, pct: 0, credits: null }];
  let acc = 0;
  let cred = 0;
  let credSeen = false;
  for (const h of hits) {
    acc += h.v;
    if (h.c !== null) {
      cred += h.c;
      credSeen = true;
    }
    points.push({
      t: h.t,
      used: acc,
      pct: (acc / cap) * 100,
      credits: credSeen ? Number(cred.toFixed(2)) : null,
    });
  }

  // 已经足够短就不抽稀，保留全部真实点
  if (points.length <= SERIES_MAX) return { start, end: winEnd, points: prune(points) };

  // 抽稀：按索引等步长，强制保留首尾
  const step = (points.length - 1) / (SERIES_MAX - 1);
  const out = [];
  for (let i = 0; i < SERIES_MAX; i++) out.push(points[Math.round(i * step)]);
  return { start, end: winEnd, points: prune(out) };
}

// 去掉时间戳重复的相邻点（同一毫秒多条请求时折线会退化），
// 并保证 used 单调不减 —— 脏数据里的负 token 不该让曲线回头。
function prune(list) {
  const out = [];
  for (const p of list) {
    const prev = out[out.length - 1];
    if (prev && p.t <= prev.t) {
      // 同一时刻：保留更大的累计值（多条请求落在同一秒）
      if (p.used > prev.used) {
        prev.used = p.used;
        prev.pct = p.pct;
        prev.credits = p.credits;
      }
      continue;
    }
    if (prev && p.used < prev.used) {
      // 脏数据里的负 token 不该让曲线回头；积分同理跟着前一个点走
      out.push({ t: p.t, used: prev.used, pct: prev.pct, credits: prev.credits });
      continue;
    }
    out.push(p);
  }
  return out;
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
    const series = seriesOf(rows, w, now);
    out.push({
      name,
      key: entry?.key || "",
      known: !!entry,
      order: meta?.order ?? 9999,
      first: !!meta?.first,
      // 额度走势：只含 deepseek-v4.1-flash 的累计用量。
      // 放在账号级别而不是窗口级别：窗口翻篇后曲线换成新窗口的，
      // 页面只需要看「当前这个窗口」怎么涨。
      series,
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