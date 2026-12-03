// publish.mjs —— 把快照写成页面能读的同源脚本，并在这里消费「一键刷新」信号。
//
// 为什么写 data.js：magpie 的插件页在沙箱里，CSP 是 connect-src 'none'，
// 页面既不能 fetch 也不能连 127.0.0.1；script-src 却允许它自己的目录。
// 所以宿主先把数据写进 page/data.js（一个给 window 赋值的脚本），页面用
// <script src="data.js"> 加载——这是唯一不违反 CSP 的取数方式。
//
// 一键刷新也走这条路，只是方向相反：
//   页面  magpie.options.set({ refreshId, refreshTarget })  →  plugins.json
//   宿主  每 tick 读一次（refresh.mjs / options.mjs）→ 发请求 → 结果写进 data.js
//
// data.js 里带一个时间戳；页面每次重新加载它（重新插入 <script>）就能刷新。
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { snapshot } from "./snapshot.mjs";
import { refreshMany, gatewayUrl } from "./refresh.mjs";
import { readSignal, readState, writeState, wasInterrupted, writeFileAtomic } from "./options.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DATA_FILE = join(HERE, "page", "data.js");

let lastWrite = 0;
let lastErr = "";

// 最近一次刷新的结果，写进 data.js 给页面看。进程重启后清空 —— 页面上
// 「上次刷新」那行本来也只对这次会话有意义（更老的结论看账本即可）。
let lastRun = { id: "", target: "", at: 0, startedAt: 0, finishedAt: 0, results: [] };
let running = null; // 正在跑的那一轮（Promise），避免重入
const seen = new Set(); // 这一进程里已经处理过的 refreshId

export function refreshStatus() {
  return {
    running: !!running,
    last: lastRun,
    handled: [...seen].slice(-20),
  };
}

function payload(data) {
  const out = { ...data };
  // 把刷新相关的东西并进快照：页面只加载一次 data.js，能一次拿全
  const st = readState();
  // 写 options 会重载宿主（本插件有 main），重启后内存里的 lastRun 就没了。
  // 从状态文件把它捞回来，页面才不会在结果刚出来时又变回「没有记录」。
  const recovered =
    lastRun.id || !st.finishedAt
      ? lastRun
      : {
          id: st.handled,
          target: st.target,
          at: st.at,
          startedAt: st.startedAt,
          finishedAt: st.finishedAt,
          results: st.results,
        };
  out.refresh = {
    gateway: gatewayUrl(),
    running: !!running,
    last: recovered,
    // 宿主被重载过、上一轮没跑完：页面据此提示「被中断」，而不是假装没事
    interrupted: !running && wasInterrupted(st) ? { id: st.handled, at: st.startedAt } : null,
  };
  return out;
}

export function publish() {
  let data;
  try {
    data = snapshot();
  } catch (e) {
    lastErr = String(e?.message ?? e);
    return { ok: false, error: lastErr, at: lastWrite };
  }
  try {
    const body = `// 由宿主生成，请勿手改。${new Date().toISOString()}\nwindow.__WB24H__ = ${JSON.stringify(payload(data))};\n`;
    // 原子写：页面随时可能用 <script src> 读这个文件，读到半截就会解析失败
    writeFileAtomic(DATA_FILE, body);
    lastWrite = Date.now();
    lastErr = "";
    return { ok: true, at: lastWrite, accounts: data.accounts.length };
  } catch (e) {
    lastErr = String(e?.message ?? e);
    return { ok: false, error: lastErr, at: lastWrite };
  }
}

// 读一次信号；「新的、没处理过的」才返回 true。
// token 用 id + 时间戳，页面每点一次都会换一个新 id。
function pendingSignal() {
  const sig = readSignal();
  if (!sig.file || !sig.found || !sig.id) return null;
  if (seen.has(sig.id)) return null;
  // 跨进程去重：宿主重启后 seen 是空的，靠状态文件里记的 handled 认出来
  const st = readState();
  if (st.handled === sig.id) {
    seen.add(sig.id);
    return null;
  }
  return sig;
}

/**
 * 看看有没有新的刷新请求；有就发。
 * @param {object} [opts] { gapMs }（测试里用来把间隔调小）
 * @returns {Promise<null|object>} 这一轮的结果
 */
export async function consumeRefresh(opts = {}) {
  const sig = pendingSignal();
  if (!sig) return null;
  if (running) return null; // 上一轮还没跑完：这一轮留到下一 tick

  // 立刻记为「已见」，避免这一轮跑的同时下一 tick 又抓同一个信号
  seen.add(sig.id);

  const target = sig.target === "*" ? "__all__" : sig.target;
  running = (async () => {
    const startedAt = Date.now();
    const names = target === "__all__" ? null : [sig.target];

    // 先把「处理中」写进状态文件：宿主万一在这一轮里重启，重启后也能认出
    // 这个 id 已经处理过，不会又发一遍（宁可少发，不可重复扣额度）。
    //
    // 这一步写不进去就不能发请求：状态文件是跨进程去重的唯一凭据，写失败
    // 意味着宿主一旦在请求途中重启，重启后会把同一个 id 再发一遍 —— 那是
    // 实打实的重复扣额度。所以失败时会话内放弃这一轮，并把原因给页面看。
    const begun = writeState({ handled: sig.id, target, at: startedAt, startedAt, results: [] });
    lastRun = { id: sig.id, target, at: sig.at, startedAt, finishedAt: 0, results: [] };
    if (!begun.ok) {
      const finishedAt = Date.now();
      const results = [
        {
          name: sig.target,
          ok: false,
          kind: "error",
          error: `无法写入刷新状态（${begun.error}），为避免重复扣额度，这一轮没有发请求。`,
        },
      ];
      lastRun = { id: sig.id, target, at: sig.at, startedAt, finishedAt, results };
      publish();
      return lastRun;
    }
    // 页面马上能看到「正在刷新…」
    publish();

    let results;
    try {
      if (names) {
        results = await refreshMany(names, { gapMs: opts.gapMs });
      } else {
        const all = snapshot()
          .accounts.filter((a) => a.known)
          .map((a) => a.name);
        results = await refreshMany(all, { gapMs: opts.gapMs });
      }
    } catch (e) {
      results = [{ name: sig.target, ok: false, kind: "error", error: String(e?.message ?? e) }];
    }

    const finishedAt = Date.now();
    lastRun = { id: sig.id, target, at: sig.at, startedAt, finishedAt, results };
    writeState({ handled: sig.id, target, at: sig.at, startedAt, finishedAt, results });
    // 立刻重写一次快照：页面下一次轮询（≤30 秒）就能看到新窗口和结果；
    // 想马上看到就点页面上的「刷新」重载 data.js。
    publish();
    return lastRun;
  })().finally(() => {
    running = null;
  });

  return running;
}

export function status() {
  return { lastWrite, lastErr, file: DATA_FILE, refresh: refreshStatus() };
}
