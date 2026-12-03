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

// ---- reset 时刻解析 -------------------------------------------------------
//
// 见过这几种写法（都在真实响应里出现过）：
//   上游中文   WorkBuddy: … 将在 2026-12-02 09:11:26 UTC+8 重置，…
//   上游英文   … reset at 2026-12-02 09:11:26
//   Command Code  Your limit resets at 2026-12-01T15:32:00.290Z.
//   magpie 短路（英文，带完整偏移）
//              workbuddy rests until 2026-12-02T09:11:26+08:00 (quota); …
//
// 三个踩过的坑：
//   1. 「秒.毫秒Z」必须认。真实账本（E:/data/usage.jsonl）里 Command Code 的
//      429 就是 `2026-12-01T15:32:00.290Z`；旧正则只认 ±hh:mm，这一条会解析成
//      NaN，整个 429 被丢掉 —— 页面于是少报「已限流」。
//   2. 文案里可能不止一个时间（有的把请求时刻写在前缀里）。取 reset 关键字
//      **之后**的第一个；没有关键字时才退到最后一个（reset 通常写在结尾）。
//   3. 时区不能一律按 +08:00 算：`Z` / `UTC` / `GMT` 要按 UTC 解，`±hh:mm`
//      与 `±hhmm` 都要支持。只有完全没提时区时，才按上游口径默认 UTC+8。

const TZ_TOKEN = "(Z|(?:UTC|GMT)(?:[+-]\\d{1,2}(?::?\\d{2})?)?|[+-]\\d{2}:?\\d{2})?";
const STAMP = new RegExp(
  `(\\d{4})-(\\d{2})-(\\d{2})[T ](\\d{2}):(\\d{2}):(\\d{2})(?:\\.(\\d{1,9}))?\\s*${TZ_TOKEN}`,
  "g",
);
// reset 的关键词锚点。长的写在前面，保证 `rests until` 先于裸 `until` 命中。
const ANCHOR = /(?:resets?\s+(?:at|until)|rests?\s+until|until|将在|重置)/i;

// 把 "Z" / "UTC" / "GMT+8" / "+08:00" / "+0800" / "" 换成分钟偏移。
function offsetMinutes(token) {
  const s = String(token || "").trim();
  if (!s) return 8 * 60; // 文案完全没提时区：上游的墙上时间口径是 UTC+8
  if (/^Z$/i.test(s)) return 0;
  if (/^(?:UTC|GMT)$/i.test(s)) return 0;
  const m = /([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(s);
  if (!m) return 8 * 60;
  const min = Number(m[2]) * 60 + Number(m[3] || 0);
  return m[1] === "-" ? -min : min;
}

// 先按 UTC 拼出「墙上时间」，再减时区偏移 —— 结果不依赖宿主时区。
function parseStamp(m) {
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4]);
  const mi = Number(m[5]);
  const ss = Number(m[6]);
  const frac = m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0;
  if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && hh <= 23 && mi <= 59 && ss <= 59)) {
    return NaN;
  }
  const wall = Date.UTC(y, mo - 1, d, hh, mi, ss, frac);
  return wall - offsetMinutes(m[8]) * 60e3;
}

export function resetOf(row) {
  // 用 `||` 而不是 `??`：空串应当继续往后找，而不是被当成有效文案。
  const text = String(row?.err || row?.error || row?.error_message || "");
  if (!text) return NaN;

  // matchAll 会克隆正则，不碰模块级 lastIndex —— 同一个正则被并发/重复调用
  // 时不会因为残留的搜索位置而漏掉匹配。
  const hits = [];
  for (const m of text.matchAll(STAMP)) {
    const t = parseStamp(m);
    if (Number.isFinite(t)) hits.push({ index: m.index, t });
  }
  if (!hits.length) return NaN;

  const a = ANCHOR.exec(text);
  if (a) {
    const after = hits.find((h) => h.index >= a.index + a[0].length);
    if (after) return after.t;
  }
  // 没有锚点、或锚点后面没跟时间：取最后一个（reset 通常写在结尾）
  return hits[hits.length - 1].t;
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
  // 丢掉时间戳在未来很远的行：跨机同步或时钟偏差会造出「窗口起点在未来」
  // 这种自相矛盾的结果。留 1 分钟容差给正常的写入延迟。
  const mine = (Array.isArray(rows) ? rows : []).filter(
    (r) => r && at(r) > 0 && at(r) <= now + 60e3,
  );
  if (!mine.length) return null;

  // 统一时间轴：429 与 200 交错处理。
  //
  // 关键点：一条 429 属于哪个窗口，由**它自己发生的时刻**决定，而不是拿它的
  // reset 值去猜。旧版在 head() 里用「answered 行的时间」驱动切窗，一旦官方
  // reset 到了却没有任何新请求，就永远切不过去，把上一窗口的整堆用量当成当前
  // 窗口 —— 这正是「重置时间已到、进度条还满着」的来源。
  const timeline = mine.slice().sort((a, b) => at(a) - at(b));

  let cur = null; // 由 200 开启的当前窗口
  let closed = null; // 最近一次收尾的窗口
  // 记录「官方点名的窗口终点」。NaN 表示 closed 是「24h 自然到期」而非官方点名，
  // 这个区别决定了下面要不要按 e - SPAN 回推起点。
  let closedReset = NaN;

  for (const r of timeline) {
    const t = at(r);

    // 固定 24h：当前窗口撑满 24h 就翻篇
    if (cur && t - cur.start >= SPAN) {
      closed = { start: cur.start, end: cur.start + SPAN, used: cur.used };
      closedReset = NaN; // 自然到期，不是官方点名的
      cur = null;
    }

    if (Number(r.status) === 429) {
      let e = resetOf(r);
      if (!Number.isFinite(e)) continue;
      // 文案里的时间是秒级精度，429 自身时刻可能带毫秒。给 5 分钟容差，
      // 否则「reset 比这一行早 1 秒」的文案会被整条丢掉，后续 200 继续累加
      // 进旧窗口（明明已经满额，却报出 30%）。
      if (e <= t - 300e3) continue;
      if (e <= t) e = t; // 已经在 t 之前：视为立即解锁

      if (cur) {
        // 当前窗口被官方点名收尾：终点一律用官方给的 reset。
        // 实测官方 reset 可能比「起点 + 24h」晚一两小时（166****2114 的
        // 11-30 那轮：起点 11:47，官方点名 15:39），若在这里钳到 24h 内，
        // 就会出现「终点已过、却还在限流」的自相矛盾。
        closed = { start: cur.start, end: e, used: cur.used };
        closedReset = e;
        cur = null;
      } else if (closed && !Number.isFinite(closedReset)) {
        // 上一窗口是 24h 自然到期收尾的。官方若点名了更晚的 reset，说明窗口
        // 实际被延后（实测晚一两小时），那就延长终点；**起点不动**。
        // 旧实现在这里回推 e - SPAN，会把真实起点整体右移（实测晚 2.18h）。
        if (e > closed.end) {
          closed = { ...closed, end: e };
          closedReset = e;
        }
      } else if (closed && Math.abs(e - closedReset) <= 3600e3) {
        // 同一轮限流的重复报错：客户端重试会把 reset 每次往前推几分钟。
        // 终点取更晚的那个，**起点保持第一次记下的真实起点**。
        // 旧实现只挡 e 完全相等，抖动 5 分钟就走进回推分支，起点漂移 2h+。
        if (e > closed.end) closed = { ...closed, end: e };
        closedReset = Math.max(closedReset, e);
      } else if (!closed || e > closed.end) {
        // 没有进行中的窗口、也没有可比的历史：按 reset 回推一个满额窗口。
        // 起点不能落在未来 —— 那会让页面显示「窗口开始：明天」。
        const start = Math.min(e - SPAN, now);
        closed = { start, end: e, used: CAP };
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
    // 脏数据里的负 token 不能把 used 拉成负数（那会让 pct 变成 -250%）
    const used = Math.max(0, Math.min(cur.used, CAP));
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

// 只保留某个模型的行（含 -sg 别名）。
//
// 故意**不接受** provider 前缀（`deepseek/deepseek-v4.1-flash`）：真实账本里
// 那 5031 条全部来自 commandcode-plan，而 readLedger 已经先按
// `provider === "workbuddy"` 过滤掉了，这里再放宽只会把别的 provider 的
// 用量混进来。真要支持前缀，应当先确认 provider 口径。
export function isModel(model, base = "deepseek-v4.1-flash") {
  const m = String(model || "").toLowerCase();
  return m === base || m === base + "-sg";
}
