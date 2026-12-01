# magpie-workbuddy-24h-window

在 magpie 里恢复「每个账号的 WorkBuddy 国内版 **deepseek-v4.1-flash 24 小时 2 亿 token 窗口**」的显示。

## 它显示什么

- 每个账号**当前窗口**是什么时候开的、什么时候重置（还剩多久）
- 窗口内**已经用了多少 token**、上限、剩余、占比
- 窗口内**已经用了多少积分**（只统计 deepseek-v4.1-flash）
- 已被官方限流（429）的账号，标出「已限流」，并按官方给的重置时间倒计时
- 点右上角按钮，可在**已用 / 剩余**两种视角间切换（会记住你的选择）
- **账号名一键打码**：点「账号：显示 / 已打码」切换，规则与 magpie 原生的
  「隐藏账号」（Settings › Privacy）完全一致，并共用同一个开关状态
- 账号顺序与 magpie 供应商页完全一致：被「设为首选」的账号固定排最前，其余
  按供应商页里拖动账号的顺序排列

## 为什么需要它

社区插件 `@magpie-community/opencode-workbuddy-auth` 从 **0.2.49** 起，把国内版
的这个窗口改成 `refusedOnly`：

```js
if (live !== null) return card(0, live, true)  // 有 429 → 100% 已用
if (win.refusedOnly) return null               // 没 429 → 什么都不显示
```

也就是说，只有撞了 429 才出现一张「100% 已用」的卡，平时看不到任何进度。
上游的理由是它把**同一个 provider 的多个账号**的估算加在一起会误报
（有人两个账号积分花完却显示 40% 剩余）。

这个插件严格**按账号分开算**，不会互相污染，而且只读展示、不参与路由
（不声明任何 provider 能力，不影响 magpie 选号）。

## 数据从哪来

| 用途 | 来源 |
|---|---|
| 有哪些账号、什么顺序 | `plugin-auth.json`（键为 `workbuddy` / `workbuddy#xxxxxx`）与 `logins.json`（`order` 字段 + `first` 首选标记） |
| 用了多少 token | magpie 的 `usage.jsonl`，只数 `in + cache_read + out`（官方实测口径） |
| 用了多少积分 | 同一份账本里的 `credits` 字段，只取落在当前窗口内的成功请求 |
| 窗口何时重置 | 官方 429 里给出的时间；未被打断时，从窗口内第一个成功请求起算 24 小时 |

**不读取任何 token，不发任何网络请求，不消耗额度。**

## 架构（为什么不是普通插件页）

magpie 的插件页跑在沙箱 iframe 里，CSP 是 `connect-src 'none'`：页面既不能
`fetch`，也不能连 `127.0.0.1`。而 `magpie.page.service` 的反向代理只在
`magpie web`（网页版）下才给页面地址，桌面窗口里没有。

所以数据这样到页面：

1. 插件宿主被 import 时（打开页面会触发它启动），`publish.mjs` 把快照算好，
   写进 `page/data.js`——一个 `window.__WB24H__ = {...}` 的**同源脚本**
2. 页面用 `<script src="data.js">` 加载它，`script-src` 允许自己的目录
3. 宿主每 30 秒重写一次；页面每 30 秒重新插入该脚本，或点「刷新」立即重载

`page/data.js` 是运行时产物，已在 `.gitignore` 里排除。

## 算法

与 0.2.48 之前那版官方卡片的推导一致：

1. 只取 `status == 200` 的行，按时间排序
2. 429 给出的 reset 是窗口的硬边界：它一到，窗口翻篇
3. 窗口起点是「上一窗口结束后第一个被应答的请求」
4. 429 仍在生效（reset 在未来且落在当前窗口内）→ 该账号标记为已限流

与旧版唯一的区别：旧版把同一 provider 的多个账号加起来，这里按账号分开。

## 安装

```bash
magpie plugin add github:FuchaZ/magpie-workbuddy-24h-window
```

或从本地目录：

```bash
magpie plugin add /path/to/magpie-workbuddy-24h-window
```

安装后在 **插件** 页左侧多一个「WorkBuddy 24h 窗口」入口，点开即用。

> 改了插件代码后需要**停用再启用**（或重启 magpie），宿主才会加载新代码。

## 关于插件页那行说明

「已安装」列表里显示的那句「为侧边栏添加一个页面，不读取 magpie 的任何内容」
是 magpie 按插件类型**自动生成**的，插件无法改写（`plugins.js` 的 `pageLine`）。
`package.json` 的 `magpie.summary` 只影响「发现」页的卡片文案。

## 打码与 magpie 原生一致

打码不是另起规则，而是照搬 magpie 的 `hideAccounts`（Settings › Privacy）：

- 字符逐个换成 `•`，邮箱保留 `@` 和 `.`
- 状态写在同一个 `localStorage` 键 `magpie.maskEmails`
- 在 magpie 设置里开关「隐藏账号」，本页会跟着变；反过来也一样

## 自检

```bash
# 窗口推算的正确性（读你的 usage.jsonl）
node verify.mjs /path/to/usage.jsonl

# 数据结构与 data.js 生成（要在 magpie 配置目录里跑）
cd <magpie 配置目录> && node <插件目录>/smoke.mjs

# 两种显示模式的渲染（不需要浏览器）
node render-check.mjs
```

## License

MIT
