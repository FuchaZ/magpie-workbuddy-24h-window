// options.mjs —— 页面与宿主之间那条唯一的窄通道。
//
// 背景：magpie 的插件页跑在 sandbox iframe 里，CSP 是 `connect-src 'none'`，
// 页面既不能 fetch 也不能连 127.0.0.1；bridge 也只给页面开了
// options.get / options.set / read(白名单) / image.* / openPlugin 这几个方法，
// 没有「随便调宿主的某个函数」这回事。
//
// 所以「点按钮 → 宿主发请求」只能这样走：
//
//   页面  magpie.options.set({ ...opts, refreshId, refreshTarget, refreshAt })
//         ↓ magpie 把 options 写进 plugins.json
//   宿主  每 2 秒读一次 plugins.json，发现 refreshId 没处理过 → 执行
//         ↓
//   宿主  结果写进页面能读的 data.js（这本就是现成的通道）
//
// 宿主**不写** plugins.json：那是 magpie 的文件，有 .lock，写它是在跟宿主抢。
// 去重靠我们自己的一份小状态文件（放在 plugins.json 旁边，那里一定可写），
// 记下「这个 refreshId 已经处理过」，于是重复轮询不会重复发请求。

import { readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { firstFile } from "./snapshot.mjs";

// 本包名，用来在 plugins.json 的 plugins[].spec 里认出自己
const PKG = "magpie-workbuddy-24h-window";
const STATE_NAME = ".wb24h-window-state.json";

// 这些键由页面写入，宿主读取；其余键（用户在 magpie 里能看到的设置）原样保留。
export const SIGNAL_KEYS = ["refreshId", "refreshTarget", "refreshAt"];

// 页面写进来的永远是字符串（magpie 的 options 是扁平键值对）
export function normalizeSignal(opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  const id = typeof o.refreshId === "string" ? o.refreshId.trim() : "";
  const target = typeof o.refreshTarget === "string" ? o.refreshTarget : "";
  const at = Number(o.refreshAt) || 0;
  return { id, target, at };
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// 写文件走「临时文件 + rename」：中途崩了也不会留下半个文件。
// rename 在同目录下是原子的（Windows 上如果目标存在，renameSync 会替换）。
//
// 这个函数同时给 publish.mjs 写 page/data.js 用：页面是 `<script src>` 直接
// 读那个文件的，非原子写会让它在 30 秒轮询时读到空文件或半截 JSON
// （实测 58550 字节的文件、6800 次覆盖写入时，12566 次读里有 5187 次是空的）。
export function writeFileAtomic(file, text) {
  const tmp = file + ".tmp";
  writeFileSync(tmp, text, "utf8");
  try {
    renameSync(tmp, file);
  } catch {
    // rename 失败（Windows 上目标被占用时是 EPERM）：先把 tmp 清掉再直接写，
    // 别把 .tmp 留在目录里。
    try {
      rmSync(tmp, { force: true });
    } catch {}
    writeFileSync(file, text, "utf8");
  }
}

function writeJsonAtomic(file, value) {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + "\n");
}

// plugins.json 的路径：就是 magpie 数据目录里那份
export function pluginsFile() {
  return firstFile("plugins.json");
}

// 从 plugins.json 里找本插件的条目。
// spec 的写法有好几种（github:owner/repo、owner/repo、包名、本地路径），
// 统一用「字符串里含包名」来认，再加 name 字段兜底。
export function entryOf(doc) {
  const list = Array.isArray(doc?.plugins) ? doc.plugins : [];
  for (const p of list) {
    if (!p || typeof p !== "object") continue;
    const spec = String(p.spec ?? "");
    const name = String(p.name ?? "");
    if (spec.includes(PKG) || name === PKG) return p;
  }
  return null;
}

// 读本插件的 options。没有 plugins.json、没有本插件条目，都只是「没有信号」，
// 不是错误 —— 页面第一次打开时本来就可能还没写过任何 options。
export function pluginOptions() {
  const file = pluginsFile();
  if (!file) return { file: null, found: false, options: {} };
  const doc = readJson(file, null);
  if (!doc) return { file, found: false, options: {} };
  const entry = entryOf(doc);
  if (!entry) return { file, found: false, options: {} };
  const options = entry.options && typeof entry.options === "object" ? entry.options : {};
  return { file, found: true, options };
}

// 读刷新信号
export function readSignal() {
  const { file, found, options } = pluginOptions();
  return { file, found, ...normalizeSignal(options) };
}

// ---- 宿主自己的状态文件 --------------------------------------------------
//
// 放在 plugins.json 旁边（magpie 数据目录），那里一定可写；放插件目录会污染
// 安装目录。文件很小，读写的代价可以忽略。

export function stateFile() {
  const p = pluginsFile();
  if (p) return join(dirname(p), STATE_NAME);
  // 找不到 plugins.json 时（例如测试环境），退到插件目录
  return join(dirname(fileURLToPath(import.meta.url)), STATE_NAME);
}

export function readState() {
  const file = stateFile();
  const doc = readJson(file, null);
  if (!doc || typeof doc !== "object") {
    return { file, handled: "", target: "", at: 0, startedAt: 0, finishedAt: 0, results: [] };
  }
  return {
    file,
    handled: typeof doc.handled === "string" ? doc.handled : "",
    target: typeof doc.target === "string" ? doc.target : "",
    at: Number(doc.at) || 0,
    startedAt: Number(doc.startedAt) || 0,
    finishedAt: Number(doc.finishedAt) || 0,
    results: Array.isArray(doc.results) ? doc.results : [],
  };
}

// 上一轮是不是「开始了但没跑完」：写完 startedAt 之后宿主被重载（页面写
// options 就会重载宿主），finishedAt 便停在 0。
//
// 这种轮次不再重发：重复发会重复扣额度，而刷新本身的价值（确认解锁 / 开启
// 计时）并不值得冒这个险。页面上会显示「上次刷新被中断」。
export function wasInterrupted(st) {
  return !!st && !!st.handled && st.startedAt > 0 && !(st.finishedAt > 0);
}

export function writeState(next) {
  const file = stateFile();
  const doc = {
    handled: String(next.handled ?? ""),
    target: String(next.target ?? ""),
    at: Number(next.at) || 0,
    startedAt: Number(next.startedAt) || 0,
    finishedAt: Number(next.finishedAt) || 0,
    results: Array.isArray(next.results) ? next.results : [],
  };
  try {
    writeJsonAtomic(file, doc);
    return { ok: true, file };
  } catch (e) {
    return { ok: false, file, error: String(e?.message ?? e) };
  }
}

// 供自检用：存在与否
export const _internals = { readJson, writeJsonAtomic, PKG, STATE_NAME };
