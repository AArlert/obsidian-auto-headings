# obsidian-auto-headings 开发日志与协作交接

本文件用于多 agent / 多人协作的**握手交接**：每个开发周期结束时，记录「做了什么、没做什么、
下一步干嘛」，让接手者无需通读全部代码即可继续。倒序排列（最新在最上），当前状态与下一步以
最新一块为准。

**接手**：第一条命令跑 **`npm run docs -- --handover`**（见根 [`CLAUDE.md`](../CLAUDE.md) §3），一次打印
「当前版本 + 本文件最新块 + 近期周期索引 + testplan 待办」；更早的来龙去脉按需翻
[`log-archive.md`](./log-archive.md)，**不必从头通读**。周期块何时写、写什么，见
[`dev-cycle` 技能](../.claude/skills/dev-cycle/SKILL.md)（流程的唯一出处）。

> **注**：历史条目中出现的「README §X.Y」均指原规格文档（已更名为 `spec.md`，章节号不变）；
> 2026-09-26 起 spec / testplan 拆成「顶层索引 + 分节文件」，此前条目里的 `spec.md#锚点`、
> `testplan.md` 行号指当时的单文件，请按 § 号 / 场景 ID 查 [`spec.md`](./spec.md)、[`testplan.md`](./testplan.md) 索引。

---

## 2026-12-15 发版 1.3.3（交接：release/1.3.3 → master）

### 做了什么

- #12（J36）用户报告同一笔记分屏输入新标题时光标留在编号前。旧版桌面端复现了后台编辑器最后触发变更，
  共用计时器写回时保护了另一窗的光标。改用同路径、同内容的活动编辑视图提交事务，保留切文件检查。
- #13（V82）用户希望 gogoga Outline 能显示仅显示编号。新增[公共 API v1](./public-api.md)，
  共享大纲缓存，按源行提供独立快照，支持未保存内容与关闭的笔记。避免第三方重复计算、在写入模式叠加编号。
- 同步 1.3.3 版本文件与双语发布说明。新增测试与手测样例。

### 没做什么

- 未修改其他插件，gogoga Outline 仍需接入。未在 Windows 和移动端复测。

### 下一步

- 核验正式 Release 的三个附件，回复 #12、#13，跟进第三方接入情况。

### 验证方式

- 37 个测试文件、1137 例通过。公共 API 文档示例另做 TypeScript 检查和模拟验证。
- Obsidian 1.15.1 Linux 桌面端临时库，逐字插入四个井号及空格。同文件分屏光标从 1.3.2 的 ch 5
  修至 ch 13（编号后），单窗和分屏异文件正常。验证 API 读未保存编辑、关闭的笔记、规则切换、
  写入模式空结果、文件和全局通知及退订。

---

## 2026-11-08 发版 1.3.2：手写编号分级、前导词、仅显示按级别过半、清除全库只清插件编号（交接：claude/foreign-lead-words → master，tag 1.3.2）

### 做了什么

- 真机走查（Test 库，经 Obsidian CLI `eval` 执行探针；装新构建后 `plugin:reload` 并自查新文案键在）：
  - `foreign-tiers.js` 补 V81（整级 `一、二、三、` 不叠编号并提示；只有一处 `〇、` 照常显示）与 J35（`第一部分` / `Step 1`
    守卫拦下、清理命令剥成裸标题）两组，连同原有 J31–J34 / H23 / V80 全过。
  - `vault-clear-tiers.js` 全过，库内原有 4 篇笔记跑前备份、跑后逐字节比对未变。实测抓出提示里的篇数把只有 `30 秒版`
    的文件也算成「带手写编号」，改为只数「确定」（`main.ts`，H24 单测补一篇只有存疑的文件）。
- 发版：`npm run bump` → 1.3.2；双语发布说明 `doc/release-notes/1.3.2.md`；testplan 与 spec 里本版条目的「未发版」换成 1.3.2。

### 没做什么

- 手机端未测；主力库 Oblivion 当时没开，真机只在 Test 库跑（主力库只跑了语料脚本对答案）。
- PR #11 未回复（本机无 `gh`）；rps007 的双小写字母分支等对方开 PR，排 1.3.3。

### 下一步

- 发版后到 Community Hub 维护者面板点「Check for new releases」送审；回复 PR #11。

### 验证方式

- `npm run preflight` 全绿；两个真机探针全过；语料脚本对答案全部相符。

---

## 2026-11-08 1.3.2 收口：仅显示模式按级别过半、清除全库只清插件编号、门槛变真绿（未发版，交接：claude/foreign-lead-words）

### 做了什么

- **需求来源**：与用户评审 1.3.2 的投入，定中心需求——带手写编号的笔记能清掉、接管；`API 要求` 这类不被误清。拿主力库
  对照：不误清一侧已到位；接管一侧写入模式到位，但新装默认的仅显示模式在 18 篇带手写编号的笔记里只认出 1 篇。
- 仅显示模式外来编号判定加「按级别过半」（`cleanup.ts` `isMostlyForeignHeadings`）：某一级至少 2 个「确定」或纯编号、
  且占该级过半即整篇不叠编号、弹提示。主力库 1 → 3 篇（Oceanus、求职追踪、时钟网络），正是整级手写编号的三篇；只有零星
  一两处的（`〇、一屏结论`、一串 `① 「问题」`）照常显示。testplan V81，spec 3.22。
- 「清除全库编号」只清插件写的编号（`CleanupOptions.keepForeign`）：手写编号一个字节不动，提示改报「另有 M 个文件带手写编号，
  未动」并指向本篇菜单「清理手写编号…」（文案键 `noticeClearedVaultUnsure` → `noticeClearedVaultForeign`，10 种语言）。
  用户确认没用过、也没见过反馈批量清手写编号；它是唯一会大面积删用户手写文字又撤销不了的路径。testplan H24（取代 H23 清库一半），
  spec 3.10，用户指南中英，探针 `vault-clear-tiers.js` 改按新行为。「清除当前文件编号」不变。
- 前导词分支保留并入 1.3.2：评审时曾提议撤回，复核后改主意——源码约 77 行，且补的 `第一部分` / `第1步` 在 master 上完全认不出；
  词表冻结，只按反馈加词（Roadmap 记了不做通用「单词 + 数字」的理由）。孤立的 `1 概述`（值 = 同级序位）保留为确定。
- 门槛变真绿：`whitelist.test.ts` 的 A–Z 断言改为只断言各语言一致的部分（产品仍按系统语言排序，中文按拼音）；加 `.gitattributes`
  统一 LF，本机全量 prettier 不再误报。本机 `npm run check` 首次全绿。
- `release/` 移出版本库（`.gitignore`），发版本来就由 Release 工作流现场构建；CLAUDE.md §5、dev-cycle、spec 4 / 7 同步。
- 新增 `CONTRIBUTING.md`（中英）与 CLAUDE.md §6「外部贡献者」：不碰 log、版本号、发布说明，testplan 状态填 🔲。起因是外部贡献者
  rps007 的 fork 分支（双小写字母序号样式，尚未开 PR）照着本仓库 CLAUDE.md 写了周期块、打了包，必然冲突。
- dev-cycle 第 2 步加「需求来源」一行与「推测性需求先进 Roadmap」；改手写编号识别须跑 `foreign-corpus.mjs --expect` 对答案。
  脚本新增 `--expect`：按守卫 / 仅显示 / 各标题档位比对答案文件，不符即非零退出。主力库答案 `doc/research/foreign-answers-oblivion.json`
  （不入库，人工逐条核对）；撤掉按级别过半时它报出 2 处不符，验证有效。

### 没做什么

- 真机未测（V81、H24、前导词 J35）；手机端未测。
- 未发版：版本号未 bump，未写 `doc/release-notes/1.3.2.md`，未打 tag；PR #11 未回复。
- rps007 的双小写字母分支：等对方开 PR，拟排 1.3.3；需提的修改见本会话评审（下拉文案只写例字 `aa, bb, cc`、别改 log / 产物）。
- testplan 积压（49 🔲 / 14 ⚠️）未清理。

### 下一步

- 真机过一遍 V81 / H24 / J35（Obsidian CLI 探针或手动），然后发 1.3.2：bump、写双语发布说明、打 tag，回复 PR #11。

### 验证方式

- `npm run check` 全绿（docs 守卫、1125 个测试、eslint、prettier）；`node scripts/foreign-corpus.mjs <主力库> --expect
  doc/research/foreign-answers-oblivion.json` 全部相符（确定 76 / 存疑 35，守卫拦 18 篇，仅显示不叠编号 3 篇）。
  未跑 `test:fuzz`（未动编号引擎）。
