// index.mjs —— magpie-workbuddy-24h-window
//
// 显示 WorkBuddy 国内版 deepseek-v4.1-flash 的「24 小时 2 亿 token 窗口」，
// 对齐社区插件 0.2.48 之前那张卡：窗口何时开、何时重置、已用多少 token。
//
// 为什么单独做：0.2.49 起中国版的窗口改成 refusedOnly —— 只有官方 429 之后
// 才显示「100% 已用」，平时什么都不显示。这里按账号分开算（不互相污染），
// 只读展示、不参与路由。
//
// 取数方式：magpie 的插件页在沙箱里，CSP 是 connect-src 'none'，页面既不能
// fetch 也不能连 127.0.0.1。所以宿主在本模块被 import 时就算好快照，写进
// page/data.js（同源脚本，script-src 允许），页面用 <script src> 加载它。

import { publish, status as pubStatus, DATA_FILE } from "./publish.mjs";
import { snapshot, accounts, readLedger } from "./snapshot.mjs";

const REFRESH_MS = 30 * 1000;
let timer = null;

function start() {
  publish(); // 立刻写一次：页面打开时就有数据
  if (timer) return;
  timer = setInterval(publish, REFRESH_MS);
  // 别让定时器拖住宿主退出
  if (typeof timer.unref === "function") timer.unref();
}

// 模块被宿主 import 时就开始
start();

// magpie 会把入口里每个导出函数当成插件跑；本插件不提供 provider 能力，
// 只借宿主的加载把数据写出来。
export function WorkBuddy24hWindow() {
  start();
  publish();
  return {
    async usage() {
      return { windows: [] };
    },
  };
}

export { publish, DATA_FILE, snapshot };
export const _internal = { snapshot, accounts, readLedger, pubStatus, publish, DATA_FILE };
