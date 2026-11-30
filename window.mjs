// window.mjs —— 24h 窗口推算，纯函数，无 IO，便于用真实账本核对。
//
// 算法与 magpie 插件 0.2.33–0.2.48 里那版 "deepseek-v4.1-flash tokens (est.)"
// 一致（旧版 index.mjs 的 freeWindowOf）：
//   - 只数 in + cache_read + out（cache_write 不计，官方实测口径）
//   - 窗口是「固定 24h」，起点是上一窗口结束后第一个被应答的请求
//   - 429 里官方给的 reset 时间是最硬的边界：它一到，窗口就翻篇
// 与旧版唯一的差别：旧版把同一个 provider 的多个账号加在一起（正是误报来源），
// 这里严格按 providerAccount 分开算，一个账号一个窗口。

export const SPAN = 24 * 3600 * 1000; // 24h
export const CAP = 2e8; // deepseek-v4.1-flash 的 24h token 上限

const at = (r) => {
  const t = Date.parse(r?.t);
  return Number.isFinite(t) ? t : 0;
};
const counted = (r) => (Number(r?.in) || 0) + (Number(r?.cache_read) || 0) + (Number(r?.out) || 0);

// 从官方 429 的中文/英文文案里取 reset 时刻
export function resetOf(row) {
  const text = String(row?.err ?? row?.error ?? row?.error_message ?? "");
  let m = /将在\s*(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})/.exec(text);
  if (!m) m = /reset at\s*(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})/.exec(text);
  if (!m) return NaN;
  const t = Date.parse(m[1].replace(" ", "T") + "+08:00");
  return Number.isFinite(t) ? t : NaN;
}

/**
 * 归一个账号的窗口。
 * @param {Array} rows  该账号在 [now-2*SPAN, now] 的账本行
 * @param {number} now
 * @returns {null|{start,end,used,cap,pct,left,refused}}
 */
export function windowOf(rows, now = Date.now()) {
  const mine = (Array.isArray(rows) ? rows : []).filter((r) => r && at(r) > 0);
  if (!mine.length) return null;

  // 官方 429 给出的 reset，是窗口的真正终点
  const edges = [];
  for (const r of mine) {
    if (Number(r.status) !== 429) continue;
    const t = resetOf(r);
    if (Number.isFinite(t)) edges.push(t);
  }
  edges.sort((a, b) => a - b);

  const answered = mine
    .filter((r) => Number(r.status) === 200 && counted(r) >= 0 && at(r) > 0)
    .sort((a, b) => at(a) - at(b));
  if (!answered.length) return null;

  // head(from)：从 answered[from] 起往回推，得到它所在窗口的起点和已用量
  const head = (from) => {
    let start = null;
    let used = 0;
    let edge = 0;
    for (let i = from; i < answered.length; i++) {
      const r = answered[i];
      const t = at(r);
      while (edge < edges.length && edges[edge] <= t) {
        start = null;
        used = 0;
        edge++;
      }
      if (start === null) start = t;
      else if (t - start >= SPAN) {
        start = t;
        used = 0;
      }
      used += counted(r);
    }
    return start === null ? null : { start, used };
  };

  // 找仍在进行中的那个窗口。逐行都试（旧版就是这样），因为一个 429 的 reset
  // 能在一段连续会话的中间把窗口切开，跳着试会漏掉那个切点。
  let w = null;
  for (let i = 0; i < answered.length; i++) {
    const h = head(i);
    if (h === null) continue;
    if (h.start + SPAN <= now) continue; // 已经过去，不是当前窗口
    w = h;
    break;
  }
  if (!w || !(w.start > 0)) return null;

  const end = w.start + SPAN;
  if (now >= end) return null;

  // 官方拒绝仍在生效：窗口就是满的，且终点由官方点名，比推算更硬
  let live = null;
  for (const r of mine) {
    if (Number(r.status) !== 429) continue;
    const t = resetOf(r);
    // 只认落在本窗口之内的那个 reset：窗口起点之前的 429 属于上一个窗口，
    // 它的 reset 早已过去（或正好是本窗口的起点），拿来当终点会把一个
    // 刚开窗、几乎没用的账号误判成满额。
    if (!Number.isFinite(t) || t <= now || t <= w.start) continue;
    if (live === null || t > live) live = t;
  }

  if (live !== null) {
    return { start: live - SPAN, end: live, used: CAP, cap: CAP, pct: 100, left: 0, refused: true };
  }

  const used = Math.min(w.used, CAP);
  return {
    start: w.start,
    end,
    used,
    cap: CAP,
    pct: (used / CAP) * 100,
    left: Math.max(0, CAP - used),
    refused: false,
  };
}

// 只保留某个模型的行（含 -sg 别名）
export function isModel(model, base = "deepseek-v4.1-flash") {
  const m = String(model || "").toLowerCase();
  return m === base || m === base + "-sg";
}
