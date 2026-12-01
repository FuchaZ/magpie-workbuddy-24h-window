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
//
// 一键刷新：页面只能写插件自己的 options（plugins.json），所以页面点按钮时
// 往 options 里放一个 refreshId；宿主每 2 秒看一次那个文件，发现新 id 就通过
// 本机 gateway 给对应账号发一条最小请求（详见 refresh.mjs / options.mjs）。
//
// ⚠ 导出口径很重要：magpie 的宿主把入口模块的**每一个函数导出**都当成一个
// 插件来跑（plugin-host 的 servers()：遍历 Object.values(mod)，函数逐个
// `fn(input, options)` 调用）。之前这里还导出了 refreshMany / snapshot 等
// 辅助函数，宿主于是拿 {client, project, ...} 去调 refreshMany(names)，
// 直接炸在 `names.map` 上。现在只导出 default 一个对象，且它带 id/server，
// 宿主就只取它（servers() 见到 default 有 id 或 server 时只返回那一个）。

import { publish, status as pubStatus, DATA_FILE, consumeRefresh, refreshStatus } from "./publish.mjs";
import { snapshot, accounts, readLedger } from "./snapshot.mjs";
import { refreshAccount, refreshMany, gatewayUrl } from "./refresh.mjs";

const REFRESH_MS = 30 * 1000; // 快照重写节奏（页面也是每 30 秒重载一次）
const SIGNAL_MS = 2000; // 刷新信号的检查节奏：点了按钮最多 2 秒开始发

let timer = null;
let signalTimer = null;

function tick() {
  // 信号要先看：有新请求就发，发完 consumeRefresh 自己会重写 data.js
  consumeRefresh().catch(() => {});
}

function start() {
  publish(); // 立刻写一次：页面打开时就有数据
  if (timer) return;
  timer = setInterval(publish, REFRESH_MS);
  // 别让定时器拖住宿主退出
  if (typeof timer.unref === "function") timer.unref();

  signalTimer = setInterval(tick, SIGNAL_MS);
  if (typeof signalTimer.unref === "function") signalTimer.unref();
}

// 模块被宿主 import 时就开始（打开页面会触发它启动）
start();

// 宿主认的那个「插件」：只此一个导出。它不提供 provider 能力，只借宿主的
// 加载把数据写出来。
function WorkBuddy24hWindow() {
  start();
  publish();
  return {
    async usage() {
      return { windows: [] };
    },
  };
}

const plugin = {
  id: "magpie-workbuddy-24h-window",
  server: WorkBuddy24hWindow,
};

export default plugin;

// 自检用的内部入口：挂在 default 对象上，而不是顶层导出 —— 顶层导出函数会被
// 宿主当插件调用，这里只能放非函数，或者藏在 default 里面。
plugin._internal = {
  snapshot,
  accounts,
  readLedger,
  pubStatus,
  publish,
  DATA_FILE,
  consumeRefresh,
  refreshAccount,
  refreshMany,
  gatewayUrl,
  refreshStatus,
};
