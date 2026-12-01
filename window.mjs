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

// 从 429 的文案里取 reset 时刻。
//
// 见过四种写法（都在真实响应里出现过）：
//   上游中文   WorkBuddy: 您的使用量已超出频率限制，将在 2026-12-02 09:11:26 UTC+8 重置，…
//   上游英文   … reset at 2026-12-02 09:11:26
//   magpie 短路（英文，带完整偏移）
//              workbuddy rests until 2026-12-02T09:11:26+08:00 (quota); no other account …
//   magpie 短路（其它措辞）… until 2026-12-02T09:11:26+08:00 …
//
// 「magpie 短路」这一条很关键：本机 gateway 发现账号还在限流时根本不打上游，
// 直接拿自己记的 reset 返回 429。不认这种写法，刷新就会报告「仍被限流但没有
// 重置时间」，白丢一条本来已经拿到的信息。
export function resetOf(row) {
  const text = String(row?.err ?? row?.error ?? row?.error_message ?? "");
  // 1) 带时区的 ISO 时刻（magpie 短路时给的就是这种）
  let m = /(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})([+-]\d{2}:\d{2})\b/.exec(text);
  if (m) {
    const t = Date.parse(`${m[1]}T${m[2]}${m[3]}`);
    if (Number.isFinite(t)) return t;
  }
  // 2) 不带时区的墙上时间：上游的文案一律是 UTC+8
  m =
    /将在\s*(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(text) ||
    /reset at\s*(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(text);
  if (!m) return NaN;
  const t = Date.parse(`${m[1]}T${m[2]}+08:00`);
  return Number.isFinite(t) ? t : NaN;
}

/**
 * 归一个账号的窗口。
 * @param {Array} rows  该账号在 [now-2*SPAN, now] 的账本行
 * @param {number} now
 * @returns {null|{start,end,used,cap,pct,left,refused,ended}}
 *
 * 返回值里：
 *   - refused=true → 官方 429 仍在生效，窗口是满的
 *   - ended=true   → 上一次窗口已经重置、但重置后还没发过请求（没有进行中的窗口）
 *   - 两者都 false → 正常进行中的窗口
 */
export function windowOf(rows, now = Date.now()) {
  const mine = (Array.isArray(rows) ? rows : []).filter((r) => r && at(r) > 0);
  if (!mine.length) return null;

  // 统一时间轴：429 与 200 交错处理。
  //
  // 关键点：一条 429 属于哪个窗口，由**它自己发生的时刻**决定，而不是拿它的
  // reset 值去猜。旧版在 head() 里用「answered 行的时间」驱动切窗，一旦官方
  // reset 到了却没有任何新请求，就永远切不过去，把上一窗口的整堆用量当成当前
  // 窗口 —— 这正是「重置时间已到、进度条还满着」的来源。
  const timeline = mine.slice().sort((a, b) => at(a) - at(b));

  let cur = null; // 由 200 开启的当前窗口
  let closed = null; // 最近一次以官方 reset 收尾的窗口
  // 记录所有「官方点名的窗口终点」，供最后判断是否仍在限流
  let closedReset = NaN;

  for (const r of timeline) {
    const t = at(r);

    // 固定 24h：当前窗口撑满 24h 就翻篇
    if (cur && t - cur.start >= SPAN) {
      closed = { start: cur.start, end: cur.start + SPAN, used: cur.used };
      closedReset = NaN;
      cur = null;
    }

    if (Number(r.status) === 429) {
      const e = resetOf(r);
      // 没有 reset 文案、或文案里的 reset 已经不在这个 429 之后：不改变窗口
      if (!Number.isFinite(e) || e <= t) continue;
      if (cur) {
        // 当前窗口被官方点名收尾：终点一律用官方给的 reset。
        // 实测官方 reset 可能比「起点 + 24h」晚一两小时（166****2114 的
        // 11-30 那轮：起点 13:47:36，推算终点 13:47:36，官方点名 15:39:25），
        // 若在这里钳到 24h 内，就会出现「终点已过、却还在限流」的自相矛盾。
        closed = { start: cur.start, end: e, used: cur.used };
        closedReset = e;
        cur = null;
      } else if (closedReset !== e && (!closed || e > closed.end)) {
        // 没有进行中的窗口、却撞了 429：窗口起点按 reset 回推。
        //
        // closedReset === e 表示这是同一轮限流的重复报错（客户端重试会连发
        // 好几条），此时必须保留第一次记下的真实起点，不能让 e - SPAN 覆盖它。
        closed = { start: e - SPAN, end: e, used: CAP };
        closedReset = e;
      }
      continue;
    }

    if (Number(r.status) === 200) {
      if (!cur) cur = { start: t, used: 0 };
      cur.used += counted(r);
    }
  }

  // 1) 有进行中的窗口（由重置后的成功请求开出来的）
  if (cur) {
    const end = cur.start + SPAN;
    if (end <= now) {
      // 窗口已到期，且没有更新的成功请求
      return { start: cur.start, end, used: 0, cap: CAP, pct: 0, left: CAP, refused: false, ended: true };
    }
    const used = Math.min(cur.used, CAP);
    return {
      start: cur.start,
      end,
      used,
      cap: CAP,
      pct: (used / CAP) * 100,
      left: Math.max(0, CAP - used),
      refused: false,
      ended: false,
    };
  }

  // 2) 没有进行中的窗口：上一次窗口以官方 reset 收尾
  if (Number.isFinite(closedReset) && closedReset > now) {
    // reset 还没到 → 仍在限流，窗口是满的
    return {
      start: closed.start,
      end: closed.end,
      used: CAP,
      cap: CAP,
      pct: 100,
      left: 0,
      refused: true,
      ended: false,
    };
  }

  if (closed) {
    // reset 已过且之后没有成功请求 → 窗口已重置，等第一次使用
    return {
      start: closed.start,
      end: closed.end,
      used: 0,
      cap: CAP,
      pct: 0,
      left: CAP,
      refused: false,
      ended: true,
    };
  }

  return null;
}

// 只保留某个模型的行（含 -sg 别名）
export function isModel(model, base = "deepseek-v4.1-flash") {
  const m = String(model || "").toLowerCase();
  return m === base || m === base + "-sg";
}
