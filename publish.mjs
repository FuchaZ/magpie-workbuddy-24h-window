// publish.mjs —— 把快照写成页面能读的同源脚本。
//
// 为什么这么做：magpie 的插件页在沙箱里，CSP 是 connect-src 'none'，
// 页面既不能 fetch 也不能连 127.0.0.1；script-src 却允许它自己的目录。
// 所以宿主先把数据写进 page/data.js（一个给 window 赋值的脚本），页面用
// <script src="data.js"> 加载——这是唯一不违反 CSP 的取数方式。
//
// data.js 里带一个时间戳；页面每次重新加载它（重新插入 <script>）就能刷新。
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { snapshot } from "./snapshot.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DATA_FILE = join(HERE, "page", "data.js");

let lastWrite = 0;
let lastErr = "";

export function publish() {
  try {
    const data = snapshot();
    const body = `// 由宿主生成，请勿手改。${new Date().toISOString()}\nwindow.__WB24H__ = ${JSON.stringify(data)};\n`;
    writeFileSync(DATA_FILE, body, "utf8");
    lastWrite = Date.now();
    lastErr = "";
    return { ok: true, at: lastWrite, accounts: data.accounts.length };
  } catch (e) {
    lastErr = String(e?.message ?? e);
    return { ok: false, error: lastErr, at: lastWrite };
  }
}

export function status() {
  return { lastWrite, lastErr, file: DATA_FILE };
}
