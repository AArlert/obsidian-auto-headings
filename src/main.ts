import {
	Editor,
	MarkdownFileInfo,
	MarkdownView,
	Notice,
	Plugin,
	TFile,
	type App,
	type EditorChange,
	type EditorRangeOrCaret,
	type HeadingCache,
	type MetadataCache,
} from "obsidian";
import {
	AutoHeadingsSettings,
	DEFAULT_SETTINGS,
	clampDebounceDelay,
	defaultPathRules,
	freshInstallPathRules,
} from "./settings/model";
import { AutoHeadingsSettingTab } from "./settings/SettingsTab";
import { ForeignNumberingCleanupModal } from "./settings/ForeignNumberingCleanupModal";
import { getMessages, isLang, type Messages, resolveLang } from "./i18n";
import {
	planPauseFileSwitch,
	planResumeFileSwitch,
	readFileSwitch,
	SWITCH_KEY,
	TEMPLATE_KEY,
	type SwitchEdit,
} from "./frontmatter";
import { renumberContent, WORD_JOINER, type Template } from "./numbering";
import { ClipboardOriginalCache, stripWordJoiners, stripWordJoinersFromHtml } from "./clipboard";
import {
	clearForeignNumberingContent,
	clearNumberingContent,
	clearPluginNumberingContent,
	countUnsure,
	hasPluginNumbering,
	hasUnclaimedForeignNumbering,
	isMostlyForeignNumbered,
	previewForeignNumberingCleanup,
	type ForeignNumberingPreviewItem,
} from "./cleanup";
import { assessForeignNumbering } from "./foreignassess";
import {
	computeHeadingRenames,
	computeSnapshotRenames,
	buildAliasMap,
	rewriteBacklinksInContent,
	snapshotHeadings,
	type HeadingRename,
	type HeadingSnapshot,
} from "./backlinks";
import { parseHeadings, type Heading } from "./parser";
import { buildNumberedOutline, sectionHeadingAt, sectionLinkParts } from "./copycommands";
import {
	NO_NUMBERING_TEMPLATE,
	normalizeRuleModes,
	resolveNumberingMode,
	resolvePathRule,
	ruleMatches,
	type NumberingMode,
	type PathRule,
} from "./pathrules";
import {
	computeVirtualNumbers,
	resolveNumberingAction,
	type VirtualHeadingLabel,
} from "./virtual/compute";
import { virtualNumberingExtension, virtualRefreshEffect } from "./virtual/editorExtension";
import type { AutoHeadingsApi } from "./api";
import { PublicHeadingNumbers } from "./virtual/publicApi";
import { VirtualOutlineDecorator } from "./virtual/outlineView";
import { VirtualReadingRenderer } from "./virtual/readingView";
import { TOC_FENCE, TocBlockRenderer, tocInsertText } from "./virtual/tocBlock";
import { diffNumberingModes, type ModeTransition } from "./virtual/modeSwitch";
import { TemplateStore } from "./templates/TemplateStore";
import {
	pushSnapshot,
	sanitizeHistory,
	type TemplateSnapshot,
	type TemplateStyle,
} from "./templates/styles";
import { summarizeTemplateUsage, type TemplateUsage } from "./settings/templateView";
import { HeadingIndex, type HeadingIndexEntry } from "./headingindex";
import { HeadingLinkCounts, resolveLinkedHeadingKeys } from "./headinglinks";
import { NoteEntry } from "./noteentry";
import { HeadingLinkSuggest } from "./headingsuggest";
import { isBlockedContext } from "./headingtrigger";
import {
	buildVcDictionaryJson,
	anchorOfDictionaryLink,
	enableAutoIntegration,
	installVcContextFilter,
	isDictionaryRegisteredInVc,
	moveBefore,
	removeDictionaryFromVc,
	replaceVcDictionaryWords,
	tryReloadVcDictionaries,
	VC_DICTIONARY_THROTTLE_MS,
	VC_MEMORY_SYNC_MS,
	vcDictionaryPath,
	vcSuggestInstance,
	type VcSuggestContext,
	type VcWordLike,
} from "./vcintegration";

/** 批量改写单个文件的结果。 */
type BatchOutcome = "changed" | "unchanged" | "skipped";

/** 批量改写的汇总：各结果的文件数 + 顺带同步的 backlink 处数。 */
export interface BatchResult {
	changed: number;
	unchanged: number;
	skipped: number;
	links: number;
}

/** M13：初始标题索引扫描的批量大小（文件数），每批让出主线程一次（方案 §2.4，可调常量）。 */
const INITIAL_SCAN_BATCH_SIZE = 200;

/**
 * obsidian-auto-headings 插件入口。
 *
 * Milestone 2：editor onChange 监听 + 各文件防抖计时器；以单一事务整文件重写回编辑器；
 * 「立即重新编号」命令；面板全局开关 ↔ 全局命令双向同步；读取 frontmatter 单文件开关。
 * 注：插件**永不改写标题层级**，多个 H1 按各模板的「起始编号层级」处理（见 numbering.ts）。
 *
 * Milestone 3：接入 {@link TemplateStore}（templates/ 懒建，第一次有模板落盘才创建）。
 *
 * Milestone 4：白名单随模板自动生效——{@link renumberContent} 缺省即按 `template.whitelist`
 * 计算豁免（命中者不写前缀、不占计数器槽位，见 numbering.ts）。
 *
 * Milestone 5：**按路径选模板** + **开关/命令重构**（见 spec.md §3.1/§3.2/§3.8）——
 * - 路径规则解析 {@link getTemplateForFile}：按 `settings.pathRules` 为每个文件挑选模板，
 *   无命中则无可用模板（自动静默跳过 / 手动弹 Notice）。
 * - 「是否运行」两层化：`autoNumber`（全局自动编号面板开关）与文件级 frontmatter 强制。
 * - **自动触发**：`autoNumber` 开 或 `fm:true`，且 `fm≠false`（见 {@link shouldAutoTrigger}）。
 * - **手动命令**：绕过全局开关与 `fm:false`，仅受「能否命中模板」约束。
 *
 * M12（CR-18，见 spec.md §3.12「独立于编号模板的触发」）：Backlink 同步有一条**不依赖**
 * {@link getTemplateForFile} 命中的触发路径（{@link shouldBacklinkStandaloneTrigger} /
 * {@link applyBacklinkStandaloneSync}），由 `updateBacklinks` 总开关统一控制（1.0.9 起与原「独立
 * 触发」开关合一，开启即全局生效）——常规编号路径本轮未处理（无模板 / 不够格自动触发）时，只要
 * 标题文本对照快照基线改写，仍同步引用链接，该路径从不写入编号前缀。
 */
export default class AutoHeadingsPlugin extends Plugin {
	settings: AutoHeadingsSettings = { ...DEFAULT_SETTINGS, pathRules: defaultPathRules() };

	/** 模板存储：读写 templates/*.json，首次启用时自动创建目录与默认模板。 */
	templateStore!: TemplateStore;

	private settingTab!: AutoHeadingsSettingTab;

	/** 以文件路径为键的防抖计时器；编辑另一个笔记不会取消当前笔记的待处理更新。 */
	private readonly debounceTimers = new Map<string, number>();

	/**
	 * 标题索引：全 vault「剥前缀后原文 → 位置」的内存索引（M13，见 headingindex.ts）。
	 * 刻意不加 private——HeadingLinkSuggest（另一个类）需要读它，与 imeComposing 完全同款先例。
	 */
	headingIndex = new HeadingIndex();
	/** 标题链接建议框实例（排到 VC 前面用，见 prioritizeHeadingSuggest）。 */
	private headingSuggest: HeadingLinkSuggest | null = null;
	/** 笔记内入口（命令 / 右键菜单 / 状态栏）；设置面板切换开关后经它刷新状态栏。 */
	noteEntry: NoteEntry | null = null;
	/** 标题被链接次数（短中文词门槛 + 候选排序的信号，见 headinglinks.ts）；与 headingIndex 同生同灭。 */
	headingLinkCounts = new HeadingLinkCounts();
	/** 标题索引增量更新的按文件去抖计时器（与 debounceTimers 同构，独立维护）。 */
	private readonly headingIndexTimers = new Map<string, number>();
	/** VC 词典文件重写的全局节流计时器（见 vcintegration.ts）。 */
	private vcDictionaryTimer: number | null = null;
	/** 上次写出的词典 JSON（1.0.27 轻量改进：内容未变不写盘，避免 iCloud/同步无谓上传）。 */
	private lastVcDictionaryJson: string | null = null;
	/** 上次成功同步进 VC 内存的词典 JSON（内容未变不重建 VC 的索引）。 */
	private lastVcMemoryJson: string | null = null;
	/** VC 内存同步的定时（不重置，见 scheduleVcDictionaryWrite）。 */
	private vcMemoryTimer: number | null = null;
	/** 词典条数截断的一次性 Notice 是否已弹过（不重复打扰）。 */
	private vcTruncationNoticed = false;

	/**
	 * 「清除全库编号」进行中标志（编号维护 TAB，见 spec.md §3.10）：置位期间
	 * {@link shouldAutoTrigger} 恒 false——批量写回会触发已打开文件的 editor-change，若不压制，
	 * 防抖到期后刚清掉的编号会被立刻编回去。仅内存标志，不持久化；清除完毕（含异常）恢复。
	 */
	private vaultClearInProgress = false;

	/**
	 * IME 组合（composition）进行中标志（0.7.17，testplan J8）：中文拼音等输入法组合期间，
	 * editor-change 会携带**尚未上屏的拼音字母**——此时防抖到点不写回、顺延一个周期，
	 * 避免把组合中间态编入标题。由 activeDocument 级 compositionstart/end 事件维护，仅内存标志。
	 */
	imeComposing = false;

	/**
	 * 各文件「上次同步点」的标题快照（Backlink 同步基线，testplan M14，见 spec.md §3.12）：
	 * 文件打开时播种、每次插件写回后刷新。有它才能看见用户在两次触发之间做的**纯文本改名**
	 * （改名发生在「编号前」快照之前，仅比较编号前后看不见）。与 `updateBacklinks` 开关无关地维护，
	 * 保证用户中途打开开关时基线已就绪。
	 */
	private readonly headingSnapshots = new Map<string, HeadingSnapshot[]>();

	/**
	 * 屏幕上那条迁移守卫 Notice（至多一条）及其对应文件（testplan J10/J13/J14）。
	 *
	 * **为什么要记住它**（1.0.19 真机反馈的根因）：守卫检查的发起方**不保证是用户正看着的那个
	 * 文件**——{@link scheduleRenumber} 的防抖计时器捕获的是**安排那一刻**的路径，用户在 A 里
	 * 敲了字、300ms 还没到就切走，计时器会在**切换之后**才到期；{@link renumberActiveFile} 更是
	 * 直接遍历**全部**打开的叶子。1.0.18 之前没有这道校验，于是出现「打开外来编号文件时不弹、
	 * 切到另一个文件反而弹出来、点进去又说没什么可清理」——那条提示说的其实是上一个文件。
	 *
	 * 三条约束由此而来（全部落在 {@link showForeignNumberingGuardNotice}）：
	 * 1. **只为当前活动文件发声**：`path` 不是 `getActiveFile()` 时直接不弹——为看不见的文件弹
	 *    提示，用户只会把它读成在说眼前这篇。
	 * 2. **同一文件至多一条**：已有一条在屏幕上就不重建，避免用户持续打字时防抖反复到期造成
	 *    闪烁 / 堆叠（Notice 是 `duration: 0` 不自动消失的）。
	 * 3. **失效即收起**：切到别的文件、或该文件已被清理干净时主动 `hide()`，不留下一条指向别处
	 *    的孤儿提示。
	 */
	private activeGuardNotice: { path: string; notice: Notice } | null = null;

	/**
	 * 剪贴板净化的会话级「净化文本 → 原文」LRU（M11，spec.md §2.8「内存映射
	 * 双通道」）：copy/cut 出口净化时记录，editor-paste 命中时还原原文避免双重编号（O9）。
	 * 只存内存、不持久化，随插件卸载丢弃。
	 */
	private readonly clipboardCache = new ClipboardOriginalCache();

	/**
	 * 阅读视图的虚拟编号渲染器（M14，见 `virtual/readingView.ts`）：onload 里创建；单测不跑 onload，
	 * 故调用处一律用可选链。
	 */
	private readingRenderer?: VirtualReadingRenderer;
	private tocRenderer?: TocBlockRenderer;
	private outlineDecorator?: VirtualOutlineDecorator;
	private publicNumbers?: PublicHeadingNumbers;

	/** 供第三方插件查询大纲编号（testplan V82）。加载完成前和卸载后不可用。 */
	get api(): AutoHeadingsApi | undefined {
		return this.publicNumbers?.api;
	}

	/**
	 * 当前界面语言的文案表（按 `settings.language` 解析，见 {@link resolveLang} / {@link getMessages}）。
	 * 命令名在 onload 注册时取一次（改语言需重载插件才更新）；Notice 在调用时取，即时生效。
	 */
	messages(): Messages {
		return getMessages(resolveLang(this.settings.language));
	}

	async onload(): Promise<void> {
		await this.loadSettings();
		const t = this.messages();

		// 向 Obsidian 注册 frontmatter 属性为复选框类型（内部 API，官方类型未声明，
		// 故以「可选方法」的结构化形状收窄，缺失时静默跳过）。注册后用户在属性面板看到
		// 勾选框，写入 true/false 而非文本。
		const mtm = (
			this.app as App & {
				metadataTypeManager?: {
					setPropertyInfo?: (key: string, info: { type: string }) => void;
				};
			}
		).metadataTypeManager;
		if (typeof mtm?.setPropertyInfo === "function") {
			mtm.setPropertyInfo(SWITCH_KEY, { type: "checkbox" });
		}

		// 初始化模板存储：载入全部模板，不建 templates/（新装判据看它在不在，testplan V5 / V78）。
		// 第一次有模板要落盘时，先把设置落盘再建目录（V79），否则新装用户只改模板会被认成老用户。
		this.templateStore = new TemplateStore(this.app.vault.adapter, this.pluginDir(), () =>
			this.saveSettings(),
		);
		await this.templateStore.init();

		this.settingTab = new AutoHeadingsSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		// 标题链接建议（M13）：EditorSuggest 建议框。此处不依赖 headingIndex/vault 扫描是否已完成——
		// onTrigger 只有在用户真正打字触发时才会被调用，届时 onload() 早已跑完。
		this.headingSuggest = new HeadingLinkSuggest(this);
		this.registerEditorSuggest(this.headingSuggest);
		// VC 可能先于本插件加载：排到它前面，「本插件优先」才不受加载顺序左右（Q41）。
		this.prioritizeHeadingSuggest();
		this.app.workspace.onLayoutReady(() => this.prioritizeHeadingSuggest());

		// 全局切换命令：与「全局自动编号」面板开关双向同步（统一经由 setAutoNumber）。
		// 命令 ID 不含插件 ID（Obsidian 注册时自动加 `auto-headings:` 前缀，审核要求不重复）。
		this.addCommand({
			id: "toggle-auto-numbering",
			name: t.cmdToggle,
			callback: async () => {
				await this.setAutoNumber(!this.settings.autoNumber);
				const m = this.messages();
				new Notice(this.settings.autoNumber ? m.noticeEnabled : m.noticeDisabled);
			},
		});

		// 立即重新编号：绕过防抖、绕过全局开关与 frontmatter false（手动命令路径，见 spec.md §3.1）。
		this.addCommand({
			id: "renumber-now",
			name: t.cmdRenumber,
			editorCallback: (editor, ctx) => {
				this.runImmediateRenumber(editor, ctx);
			},
		});

		// 清除当前文件编号：剥离当前文件所有标题的编号前缀（M6，见 spec.md §3.10）。
		this.addCommand({
			id: "clear-numbering",
			name: t.cmdClear,
			editorCallback: (editor, ctx) => {
				this.runClearNumbering(editor, ctx);
			},
		});

		// 清理非本插件的标题编号：只剥「不含 WJ」的手写 / 外来编号，保留插件自己写的（0.6.6，spec §3.10）。
		this.addCommand({
			id: "clear-foreign-numbering",
			name: t.cmdClearForeign,
			editorCallback: (editor, ctx) => {
				this.runClearForeignNumbering(editor, ctx);
			},
		});

		// 清除本文件残留编号（M14，spec §3.22「残留前缀」）：只在仅显示文件里出现——写入文件清了
		// 下一次按键又会被编回去，这条命令对它没有意义。
		this.addCommand({
			id: "clear-stale-numbering",
			name: t.cmdClearStale,
			editorCheckCallback: (checking, editor, ctx) => {
				if (!this.isVirtualFile(ctx.file?.path)) {
					return false;
				}
				if (!checking) {
					this.runClearStaleNumbering(editor, ctx);
				}
				return true;
			},
		});

		// 笔记内入口（M16，spec §3.24）：跳过标记 / 整节升降级 / 单篇模板 / 右键菜单 / 状态栏。
		this.noteEntry = new NoteEntry(this);
		this.noteEntry.register();

		// 复制编号大纲 / 复制当前小节链接（R 组，spec.md §A.11）：接线在独立方法，纯逻辑在 copycommands.ts。
		this.registerCopyCommands();
		this.registerTocInsert();

		// 虚拟编号渲染（M14，spec §3.22）：编辑视图用 CM6 装饰，阅读视图用 post-processor，永不写文件。
		this.registerEditorExtension(virtualNumberingExtension(this));
		this.readingRenderer = new VirtualReadingRenderer(this);
		this.registerMarkdownPostProcessor(this.readingRenderer.postProcessor);
		// 阅读视图只重渲染改过的段落：文件内容一变，就让该文件已渲染的段落按最新行号重新核对编号
		// （兜住「删掉一个标题、没有段落重渲染」这类情形，见 readingView.ts 顶部说明）。
		this.registerEvent(
			this.app.metadataCache.on("changed", (file) => {
				this.readingRenderer?.scheduleSweep(file.path);
				this.tocRenderer?.refreshPath(file.path);
				this.outlineDecorator?.invalidate(file.path);
				this.publicNumbers?.notify(file);
			}),
		);
		// 只读目录块 `ah-toc`（M17-B，spec §3.25）：渲染成带虚拟编号的目录，不写文件。
		this.tocRenderer = new TocBlockRenderer(this);
		this.registerMarkdownCodeBlockProcessor(TOC_FENCE, this.tocRenderer.processor);
		// 内置大纲面板也显示虚拟编号（1.2.0，见 virtual/outlineView.ts）：大纲自己刷新时由观察器跟上；
		// 新开 / 关闭 / 延迟加载完的大纲靠布局事件挂上或摘掉观察器。
		this.outlineDecorator = new VirtualOutlineDecorator(this, this.app.workspace);
		const attachOutlines = () => this.outlineDecorator?.attachAll();
		this.registerEvent(this.app.workspace.on("layout-change", attachOutlines));
		this.registerEvent(this.app.workspace.on("active-leaf-change", attachOutlines));
		this.app.workspace.onLayoutReady(attachOutlines);

		// 实时编辑监听：editor onChange → 重置该文件的防抖计时器（编号 + M13 标题索引各一套）。
		this.registerEvent(
			this.app.workspace.on("editor-change", (editor, info) => {
				this.scheduleRenumber(editor, info);
				this.scheduleHeadingIndexUpdate(editor, info);
			}),
		);

		// IME 组合状态（J8）：挂当前活动窗口的 document（activeDocument，弹出窗口兼容），
		// 编辑器与设置面板输入框的组合都能覆盖。
		this.registerDomEvent(activeDocument, "compositionstart", () => {
			this.imeComposing = true;
		});
		this.registerDomEvent(activeDocument, "compositionend", () => {
			this.imeComposing = false;
			// 上屏后补触发一轮标题建议（testplan Q44）：拼字期间本插件按设计不弹，VC 却照常占位；
			// 上屏若不改变文档（拼的就是英文字母），Obsidian 不会再触发，VC 的框就一直挂着。
			window.setTimeout(() => this.headingSuggest?.retriggerAfterComposition(), 0);
		});

		// 剪贴板净化（M11，spec.md §2.8；1.0.16 起恒开无开关）：copy/cut 出口剥 WJ + editor-paste
		// 命中还原。主窗口挂一份，弹出窗口在 window-open 时各挂一份（registerDomEvent 随插件
		// 卸载自动清理，重复打开同一弹窗会重新注册、旧监听随窗口销毁）。
		this.registerClipboardSanitizer(activeDocument);
		this.registerEvent(
			this.app.workspace.on("window-open", (ww) => {
				this.registerClipboardSanitizer(ww.doc);
			}),
		);
		this.registerEvent(
			this.app.workspace.on("editor-paste", (evt, editor, info) => {
				if (evt.defaultPrevented) {
					return;
				}
				if (this.restoreSanitizedPaste(evt, editor, info)) {
					evt.preventDefault();
				}
			}),
		);

		// 文件打开：① 按当前生效模板自动重排（J9，用户需求：路径规则改投模板后无需先编辑，
		// 打开即刷新）；② 播种标题快照（M14 基线）。①在前——若①写回，快照会随 applyRenumber
		// 内的 syncAndSnapshot 一并刷新为写回后的状态，②的 has() 判断因此自然短路、不重复播种。
		this.registerEvent(
			this.app.workspace.on("file-open", (file) => {
				// 「不选就记住」离开即忘（Q63）：只留刚打开的这一篇。
				this.headingSuggest?.dismissed.keepOnly(file?.path ?? null);
				if (!file) {
					return;
				}
				this.renumberOnOpen(file);
				if (this.headingSnapshots.has(file.path)) {
					return;
				}
				void this.app.vault
					.cachedRead(file)
					.then((content) => {
						if (!this.headingSnapshots.has(file.path)) {
							this.headingSnapshots.set(file.path, snapshotHeadings(content));
						}
					})
					.catch(() => {
						/* 读取失败则不播种，回退到「编号前→编号后」口径。 */
					});
			}),
		);

		// 文件改名 / 删除时同步快照键，避免基线错挂到旧路径。
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				this.outlineDecorator?.invalidate(oldPath);
				this.outlineDecorator?.invalidate(file.path);
				if (file instanceof TFile) this.publicNumbers?.notify(file);
				const snap = this.headingSnapshots.get(oldPath);
				if (snap) {
					this.headingSnapshots.delete(oldPath);
					this.headingSnapshots.set(file.path, snap);
				}
				if (this.activeGuardNotice?.path === oldPath) {
					this.activeGuardNotice.path = file.path;
				}
			}),
		);
		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				this.outlineDecorator?.invalidate(file.path);
				if (file instanceof TFile) this.publicNumbers?.notify(file);
				this.headingSnapshots.delete(file.path);
				this.dismissGuardNotice(file.path);
			}),
		);

		// 标题索引（M13）：初始全量扫描 + 增量维护监听器，延后到布局就绪后注册/执行——避免拖慢
		// 启动；且避免 vault.on("create") 在启动时为每个既存文件重放一遍（obsidian.d.ts 官方说明）。
		// 监听器必须先于初始扫描注册：扫描期间发生的真实变更不能被漏掉（setFile 幂等，重叠无害）。
		this.app.workspace.onLayoutReady(() => {
			// 出链变化 → 重算该文件对「标题被链接次数」的贡献（metadataCache 解析完才有 links）。
			this.registerEvent(
				this.app.metadataCache.on("changed", (file) => {
					if (this.headingSuggestOn()) {
						this.refreshHeadingLinkCounts(file.path);
					}
				}),
			);
			this.registerEvent(
				this.app.vault.on("create", (f) => {
					if (f instanceof TFile && f.extension === "md") {
						void this.indexSingleFile(f);
					}
				}),
			);
			this.registerEvent(
				this.app.vault.on("modify", (f) => {
					if (f instanceof TFile && f.extension === "md") {
						void this.indexSingleFile(f);
					}
				}),
			);
			this.registerEvent(
				this.app.vault.on("delete", (f) => {
					this.headingIndex.removeFile(f.path);
					this.headingLinkCounts.removeSource(f.path);
					this.scheduleVcDictionaryWrite();
				}),
			);
			this.registerEvent(
				this.app.vault.on("rename", (f, oldPath) => {
					if (f instanceof TFile && f.extension === "md") {
						this.headingIndex.renameFile(oldPath, f.path, f.basename);
						this.headingLinkCounts.renameSource(oldPath, f.path);
					} else {
						this.headingIndex.removeFile(oldPath);
						this.headingLinkCounts.removeSource(oldPath);
					}
					this.scheduleVcDictionaryWrite(); // 路径 / 文件名变了，词典里的链接要跟着变
				}),
			);
			const indexReady = this.buildInitialHeadingIndex();
			// M13（1.0.28）：已联动用户（升级/重启场景）的词典同步——VC 只在启动与
			// 「Reload custom dictionaries」命令两个时机加载词典（已对照 VC 源码核实），
			// 词典文件被我们重写后 VC 不会自动重读；启动时主动重写一次 + reload（带重试）。
			// **必须等索引建完**（Q45 实测）：原先两者并行，同步抢先写出一本空词典，VC 重启后一个标题都没有。
			if (this.settings.vcIntegrationMode !== "off") {
				void indexReady.then(() => this.syncVcDictionaryAfterStartup());
			}
		});
		this.publicNumbers = new PublicHeadingNumbers((file) => this.readOutlineLabels(file));
	}

	/** 优先读取正在编辑的内容，阅读视图或未打开的笔记走缓存读。只接受当前库里的原文件。 */
	private async readOutlineLabels(file: TFile): Promise<VirtualHeadingLabel[] | null> {
		const { workspace, vault } = this.app;
		const path = file.path;
		if (!this.isVirtualFile(path) || vault.getAbstractFileByPath(path) !== file) return null;
		const active = workspace.getActiveViewOfType(MarkdownView);
		const view =
			active?.file === file && active.getMode() === "source"
				? active
				: workspace
						.getLeavesOfType("markdown")
						.map((leaf) => leaf.view)
						.find(
							(v): v is MarkdownView =>
								v instanceof MarkdownView &&
								v.file === file &&
								v.getMode() === "source",
						);
		const content = view ? view.editor.getValue() : await this.readFileContent(path);
		if (
			content === null ||
			this.vaultClearInProgress ||
			file.path !== path ||
			vault.getAbstractFileByPath(path) !== file
		)
			return null;
		return this.outlineDecorator?.labelsFor(path, content.replace(/\r\n/g, "\n")) ?? null;
	}

	onunload(): void {
		const numbers = this.publicNumbers;
		this.publicNumbers = undefined;
		numbers?.dispose();
		// 清理所有待处理的防抖计时器，避免向已卸载插件的回调写入。
		for (const timer of this.debounceTimers.values()) {
			window.clearTimeout(timer);
		}
		this.debounceTimers.clear();
		this.readingRenderer?.dispose();
		this.tocRenderer?.dispose();
		this.outlineDecorator?.dispose(); // 大纲恢复原样，不留编号属性（testplan V43）。
		this.headingSnapshots.clear();
		this.activeGuardNotice?.notice.hide();
		this.activeGuardNotice = null;
		// M13：标题索引与 VC 词典计时器一并清理，索引内存立即释放。
		for (const timer of this.headingIndexTimers.values()) {
			window.clearTimeout(timer);
		}
		this.headingIndexTimers.clear();
		this.headingIndex.clear();
		this.headingLinkCounts.clear();
		this.clearVcSyncTimers();
	}

	/**
	 * 设置「全局自动编号」开关并持久化，作为面板开关与命令之间的单一数据源，确保两者双向同步。
	 */
	async setAutoNumber(autoNumber: boolean): Promise<void> {
		this.settings.autoNumber = autoNumber;
		await this.saveSettings();
		// 若设置面板当前打开，刷新以反映最新状态（含「兜底缺失提示条」的显隐）。
		this.settingTab.display();
	}

	/** 打字时建议标题链接是否开着（关着不建索引）。 */
	headingSuggestOn(): boolean {
		return this.settings.headingLinkSuggestEnabled;
	}

	/**
	 * 设置「打字时建议标题链接」开关并持久化（M13）：开启且索引尚未构建时立即补建（不必重载插件）；
	 * 关闭时立即清空索引——兑现「关闭即零成本」（索引完全不构建，见 headingindex.ts）。面板开着时随之重绘。VC 联动状态与词典维护照旧，再打开即恢复原样。
	 */
	async setHeadingLinkSuggestEnabled(enabled: boolean): Promise<void> {
		this.settings.headingLinkSuggestEnabled = enabled;
		await this.saveSettings();
		this.settingTab?.display();
		if (enabled && this.headingIndex.size === 0) {
			void this.buildInitialHeadingIndex();
		} else if (!enabled) {
			this.headingIndex.clear();
			this.headingLinkCounts.clear();
			// 同 setVcIntegrationOff：清写盘缓存，下次开启必须重新落盘。
			this.lastVcDictionaryJson = null;
			this.lastVcMemoryJson = null;
		}
	}

	/** 本插件 VC 词典文件的完整路径（固定位于插件目录下，见 vcintegration.ts）。 */
	vcDictionaryFilePath(): string {
		const pluginDir =
			this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
		return vcDictionaryPath(pluginDir);
	}

	/**
	 * 手动配置模式（M13，见方案 §5.10）：生成/刷新词典文件并落盘模式选择。
	 * 不碰 Various Complements 的任何配置文件。
	 */
	async enableVcManualIntegration(): Promise<void> {
		this.settings.vcIntegrationMode = "manual";
		await this.saveSettings();
		await this.writeVcDictionary();
	}

	/**
	 * 自动配置模式（M13，见方案 §5.7/§5.9）：探测 → 写入 VC 配置（分层防御）→ 落盘模式 →
	 * reload 命令调用与兜底。校验失败时**不写入** "auto"，模式保持原值，由设置面板重绘复位。
	 */
	async enableVcAutoIntegration(): Promise<void> {
		const t = this.messages();
		const path = this.vcDictionaryFilePath();
		const result = await enableAutoIntegration(this.app, path);
		if (result.outcome === "ok") {
			this.settings.vcIntegrationMode = "auto";
			await this.saveSettings();
			await this.writeVcDictionary();
			new Notice(t.noticeVcAutoWriteSuccess);
			const reloaded = await tryReloadVcDictionaries(this.app);
			if (!reloaded) {
				// 写入成功但 reload 失败：独立提示，不能与「写入失败」混为一谈。
				new Notice(t.noticeVcReloadFailed);
			}
			return;
		}
		if (result.outcome === "invalid-shape") {
			new Notice(t.noticeVcAutoWriteInvalidShape);
			return; // 设置保持不变（面板下拉由 display() 重绘复位）。
		}
		new Notice(t.noticeVcAutoWriteNotInstalled); // not-installed / disabled-and-no-file
	}

	/**
	 * 切回「不联动」（M13，见方案 §5.10）：停止后续词典文件维护。
	 * **不删除**已生成的词典文件、**不撤销**已写入 VC 的其余配置（「这个值当初是不是我们改的」这类
	 * 状态追踪复杂度与收益不成比例）。词典路径要不要从 VC 移除由设置面板先问用户（Q35），见
	 * {@link removeVcDictionaryRegistration}——不移除的话 VC 会一直加载这份不再更新的旧词典。
	 */
	async setVcIntegrationOff(): Promise<void> {
		this.settings.vcIntegrationMode = "off";
		await this.saveSettings();
		this.clearVcSyncTimers();
		// 清掉写盘缓存：用户可能在关闭期间手动删除/改动词典文件，下次开启必须重新落盘。
		this.lastVcDictionaryJson = null;
		this.lastVcMemoryJson = null;
	}

	/**
	 * 把本插件的建议框排到 VC 的建议框之前（testplan Q41）。Obsidian 按注册顺序取第一个触发的建议框；
	 * 让路给 VC 时本插件的 onTrigger 直接返回 null，排在前面也不抢，故无条件挪。`editorSuggest.suggests`
	 * 不在官方 API 里，结构认不出就静默不动。
	 */
	private prioritizeHeadingSuggest(): void {
		const registry = (this.app.workspace as { editorSuggest?: { suggests?: unknown } })
			.editorSuggest;
		const vc = vcSuggestInstance(this.app);
		if (this.headingSuggest && vc && Array.isArray(registry?.suggests)) {
			moveBefore(registry.suggests as unknown[], this.headingSuggest, vc);
		}
	}

	/**
	 * 词典联动开着时，确保 VC 的建议框套着上下文过滤（testplan Q46，见 vcintegration.ts
	 * `installVcContextFilter`）。由本插件建议框的 onTrigger 每次键入时调用——它总在 VC 之前跑，
	 * VC 重开换了新实例也能当场补上；已套过时是一次属性判断。
	 */
	ensureVcContextFilter(): void {
		if (this.settings.vcIntegrationMode === "off") {
			return;
		}
		const restore = installVcContextFilter(this.app, this.vcDictionaryFilePath(), (word, ctx) =>
			this.shouldDropVcWord(word, ctx),
		);
		if (restore) {
			this.register(restore); // 本插件卸载时还原 VC 的方法
		}
	}

	/**
	 * VC 候选里一个**本插件词典**的词要不要去掉（testplan Q46 / Q48）。对照的是本插件的实时索引，所以不受
	 * VC 词典同步快慢影响：
	 * - 光标处在 `[[` / `#` / `[` 上下文（让给 Obsidian 原生补全，与本插件建议框同一判据）；
	 * - 指向的标题已不在索引里（改名 / 删除后 VC 内存还没同步——用户实测正文里冒出已不存在的旧标题）；
	 * - 已成套话标题；
	 * - 正是光标所在的这一行（正在写的标题，不建议给它自己；同一篇笔记的其他标题照常）。
	 * 词条认不出（不是本插件生成的形状）时保留，交给 VC。
	 */
	private shouldDropVcWord(word: VcWordLike, ctx: VcSuggestContext): boolean {
		if (!this.settings.headingLinkSuggestEnabled) {
			return true; // 关着时 VC 框里也不出标题（词典文件还留着，spec §3.23 / Q55）
		}
		if (ctx.editor && ctx.start && ctx.end) {
			const line = ctx.editor.getLine(ctx.end.line);
			if (isBlockedContext(line.slice(0, ctx.end.ch), ctx.start.ch)) {
				return true;
			}
		}
		const path = word.description;
		const anchor = anchorOfDictionaryLink(word.insertedText);
		if (!path || anchor === null) {
			return false;
		}
		const entry = this.headingIndex.findByAnchor(path, anchor);
		if (!entry || this.headingIndex.isGenericKey(entry.matchKey)) {
			return true;
		}
		return ctx.file?.path === path && ctx.start?.line === entry.lineIndex;
	}

	/** 启用中的 VC 是否还挂着本插件的词典（切回「不联动」时问要不要移除、面板过期提示，Q35/Q36）。 */
	isVcDictionaryRegistered(): boolean {
		return isDictionaryRegisteredInVc(this.app, this.vcDictionaryFilePath());
	}

	/**
	 * 从 VC 移除本插件的词典路径并重载 VC 词典（testplan Q35/Q36）。只删那一行，VC 其余设置不回滚
	 * （理由见 vcintegration.ts removeDictionaryFromVc）。词典文件本身留在插件目录，不删。
	 */
	async removeVcDictionaryRegistration(): Promise<void> {
		const t = this.messages();
		const result = await removeDictionaryFromVc(this.app, this.vcDictionaryFilePath());
		if (result === "unavailable") {
			new Notice(t.noticeVcDictRemoveFailed);
			return;
		}
		if (result === "ok" && !(await tryReloadVcDictionaries(this.app))) {
			new Notice(t.noticeVcReloadFailed);
			return;
		}
		new Notice(t.noticeVcDictRemoved);
	}

	/**
	 * 按路径规则解析**某文件**应使用的模板（见 spec.md §3.8）。
	 *
	 * 用 `settings.pathRules` 对文件路径做具体度解析，命中规则后按模板名取模板。无任何规则
	 * 匹配（含 `/` 根规则被删）、或规则引用的模板已不存在时，返回 `null`（该文件**无可用模板**）。
	 *
	 * @param filePath 文件在仓库中的相对路径；为空时返回 `null`。
	 */
	getTemplateForFile(filePath: string | undefined | null): Template | null {
		if (!filePath) {
			return null;
		}
		const rule = resolvePathRule(this.settings.pathRules, filePath);
		if (!rule) {
			return null;
		}
		if (rule.template === NO_NUMBERING_TEMPLATE) {
			// 「不编号」伪模板（M12，testplan K15）：该路径明确关闭编号——文件夹级的 frontmatter
			// `false`。伪模板参与具体度解析并可胜出，故能压过更泛的根规则；已有编号冻结不动。
			return null;
		}
		// 单篇模板（M16，spec §3.24）：frontmatter 指向存在的模板则覆盖规则模板；指向不存在的忽略。
		const override = this.noteTemplateName(filePath);
		const overridden = override ? this.templateStore.get(override) : undefined;
		return overridden ?? this.templateStore.get(rule.template) ?? null;
	}

	/** 读某文件 frontmatter 里的单篇模板名（走元数据缓存，同步；缺省 / 非字符串返回 `null`）。 */
	noteTemplateName(filePath: string): string | null {
		const cache = this.app.metadataCache as Partial<MetadataCache> | undefined;
		const fm = cache?.getCache?.(filePath)?.frontmatter;
		const v: unknown = fm?.[TEMPLATE_KEY];
		return typeof v === "string" && v.trim() ? v.trim() : null;
	}

	/**
	 * 某文件解析出的规则是否为「不编号」伪模板（M12，testplan K15）。
	 * 供手动命令区分「路径设为不编号」与「未匹配任何规则」两种无模板情形，给出不误导的提示。
	 */
	resolvesToNoNumbering(filePath: string | undefined | null): boolean {
		if (!filePath) {
			return false;
		}
		const rule = resolvePathRule(this.settings.pathRules, filePath);
		return rule?.template === NO_NUMBERING_TEMPLATE;
	}

	/**
	 * 某文件的编号模式（M14，spec §3.22）：`"virtual"` 只显示不写，`"write"` 写入，`null` 无规则 /「不编号」。
	 */
	numberingModeFor(filePath: string | undefined | null): NumberingMode | null {
		return filePath ? resolveNumberingMode(this.settings.pathRules, filePath) : null;
	}

	/** 某文件是否为「仅显示」模式（M14）：所有编号写入路径据此跳过它。 */
	isVirtualFile(filePath: string | undefined | null): boolean {
		return this.numberingModeFor(filePath) === "virtual";
	}

	/**
	 * 自动路径是否应往该文件**写**编号：够格自动触发（{@link shouldAutoTrigger}），且不是仅显示文件
	 * （M14）。仅显示文件在这里返回 false 后，`scheduleRenumber` 会自动落到 backlink 独立同步分支，
	 * 手动改标题时链接照样跟随（spec §3.22「写入路径的隔离」）。
	 */
	private shouldAutoWrite(content: string, filePath: string | undefined | null): boolean {
		return this.shouldAutoTrigger(content) && !this.isVirtualFile(filePath);
	}

	/**
	 * 某文件此刻应显示的虚拟编号（M14，spec §3.22）；不该显示时返回 `null`。
	 * 供编辑视图与阅读视图的渲染器调用（周期 2）。门控与写入模式完全一致（{@link resolveNumberingAction}），
	 * 另外过半标题带手写编号（{@link isMostlyForeignNumbered}）的文件不渲染，避免屏幕上出现两套数字。
	 */
	virtualNumberingFor(filePath: string, content: string): VirtualHeadingLabel[] | null {
		const template = this.getTemplateForFile(filePath);
		const action = resolveNumberingAction({
			retired: this.settings.retired === true,
			clearing: this.vaultClearInProgress,
			fileSwitch: readFileSwitch(content),
			autoNumber: this.settings.autoNumber,
			mode: this.numberingModeFor(filePath),
			hasTemplate: template !== null,
		});
		if (action !== "virtual" || !template || isMostlyForeignNumbered(content)) {
			return null;
		}
		const { prefixes, suffixes } = this.strippableAffixes();
		return computeVirtualNumbers(content, template, {
			strippablePrefixes: prefixes,
			strippableSuffixes: suffixes,
		});
	}

	/**
	 * **自动触发**是否应进行（见 spec.md §3.1 自动路径）。判定顺序：
	 * - frontmatter `false` → 不触发（即便全局开关开）。
	 * - frontmatter `true` → 触发（文件级强制 opt-in，即便全局开关关）。
	 * - 缺省 / 非法值 → 跟随「全局自动编号」开关。
	 *
	 * 注意：本判定仅决定「是否够格自动触发」，是否真正写入还取决于能否命中模板（见
	 * {@link getTemplateForFile}）。手动命令不走此判定。
	 */
	shouldAutoTrigger(content: string): boolean {
		// 已交还所有权（M12「固化编号并交还所有权」）：**硬闸，必须在 frontmatter 判断之前**。
		// `fm:true` 的文件本就绕开全局开关，若让它在此闸之后被检查，固化后一编辑就会在已成
		// 普通文本的编号上再叠一层新前缀 → 双重编号。想恢复接管走设置面板的「恢复接管」。
		if (this.settings.retired) {
			return false;
		}
		if (this.vaultClearInProgress) {
			return false; // 清除全库进行中：临时压制自动编号，完毕恢复（见 clearAllVaultNumbering）。
		}
		const sw = readFileSwitch(content);
		if (sw === false) {
			return false;
		}
		if (sw === true) {
			return true;
		}
		return this.settings.autoNumber;
	}

	/**
	 * 在指定 document 上挂 copy/cut 出口净化监听（spec.md §2.8 copy/cut 端）。
	 * 主窗口与每个弹出窗口各挂一份；监听在**冒泡阶段**执行——CM6（编辑器路径）在更深的
	 * contentDOM 上已处理完毕，据 `defaultPrevented` 区分两条路径（见 {@link sanitizeClipboardEvent}）。
	 */
	private registerClipboardSanitizer(doc: Document): void {
		const handler = (evt: ClipboardEvent): void => {
			this.sanitizeClipboardEvent(evt, doc);
		};
		this.registerDomEvent(doc, "copy", handler);
		this.registerDomEvent(doc, "cut", handler);
	}

	/**
	 * copy/cut 出口净化（spec.md §2.8）：选区含 WJ 才介入，两条路径——
	 * - **已被接管**（编辑器路径：CM6 已 `setData("text/plain")` + `preventDefault()`，剪切的
	 *   选区删除也已完成）：净化覆写 `text/plain`（已写入的 `text/html` 一并剥 WJ），并把
	 *   `规范化(净化文本) → 原文` 记入内存 LRU 供粘贴回还原。不改 `defaultPrevented`、不删其他
	 *   格式，对 CM6 与其他插件最小侵入。
	 * - **未被接管**（阅读模式等原生默认复制）：按 DOM 选区自构造净化 payload（`text/plain` +
	 *   保留富文本的 `text/html`）后 `preventDefault()`。**此路不记 LRU**：渲染文本不含 `##`
	 *   标记，粘贴回编辑器构不成标题行，无 O9 风险。
	 * 降级默认值：任一步缺失 / 抛错一律不介入，剪贴板维持现状（等于本功能不存在）。
	 */
	private sanitizeClipboardEvent(evt: ClipboardEvent, doc: Document): void {
		const data = evt.clipboardData;
		if (!data) {
			return;
		}
		try {
			if (evt.defaultPrevented) {
				const original = data.getData("text/plain");
				if (!original.includes(WORD_JOINER)) {
					return;
				}
				const html = data.getData("text/html");
				data.setData("text/plain", this.clipboardCache.record(original));
				if (html.includes(WORD_JOINER)) {
					data.setData("text/html", stripWordJoinersFromHtml(html));
				}
				return;
			}
			const selection = doc.defaultView?.getSelection() ?? null;
			const text = selection ? selection.toString() : "";
			if (!selection || !text.includes(WORD_JOINER)) {
				return;
			}
			const html = renderSelectionHtml(doc, selection);
			data.setData("text/plain", stripWordJoiners(text));
			if (html) {
				data.setData("text/html", stripWordJoinersFromHtml(html));
			}
			evt.preventDefault();
		} catch {
			/* 任一步失败：不介入、维持现状（spec §2.8 降级默认值）。 */
		}
	}

	/**
	 * paste 端回程还原（spec.md §2.8）：全部判断**同步**完成，任一守卫不过即返回 `false`——
	 * 调用方（editor-paste 注册处）据此不调用 `preventDefault`，原生粘贴管线零影响接管。
	 * 依次校验：他人已 `preventDefault`（调用方已判断一次，这里重复判断为防御性兜底，
	 * 供本方法被单独调用时仍安全）/ 无文本 / LRU 未命中（外部内容或改动过、过期，当新内容
	 * 处理）/ 目标文件编号未生效（全局关、frontmatter `false`、无模板命中——此时没有编号
	 * 引擎兜底，还原反而把 WJ 重新引入用户声明「别碰」的文件；引擎不跑也不存在双重编号）/
	 * 多光标（原生多光标粘贴有按行分配语义，不模仿）。全过 → 接管并整段插入原文，返回
	 * `true`：WJ 完好、编号仍是「被认领」状态，后续防抖重编正常改写序号，不产生 O9 双重编号。
	 */
	private restoreSanitizedPaste(
		evt: ClipboardEvent,
		editor: Editor,
		info: MarkdownView | MarkdownFileInfo,
	): boolean {
		if (evt.defaultPrevented) {
			return false;
		}
		try {
			const text = evt.clipboardData?.getData("text/plain") ?? "";
			if (!text) {
				return false;
			}
			const original = this.clipboardCache.lookup(text);
			if (original === null) {
				return false;
			}
			if (
				!info.file ||
				// 仅显示文件（M14）：还原原文会把带 WJ 的编号写进文件，只接受净化后的文本。
				!this.shouldAutoWrite(editor.getValue(), info.file.path) ||
				!this.getTemplateForFile(info.file.path)
			) {
				return false;
			}
			if (editor.listSelections().length > 1) {
				return false;
			}
			editor.replaceSelection(original);
			return true;
		} catch {
			/* 任一步失败：放行原生粘贴管线（spec §2.8 降级默认值）。 */
			return false;
		}
	}

	/**
	 * 收集**全部模板各级别在用的前缀 / 后缀并集**，供剥离时识别历史前缀（方案 A，见
	 * {@link renumberContent} 的 `strippablePrefixes` / `strippableSuffixes`）。
	 *
	 * 解决 testplan B2/B3：用户把某模板的前缀（如「第」）改走、或在多模板间切换后，文件里用
	 * **旧前缀**写出的历史编号若只认当前模板值就剥不掉、会叠加。把所有模板用过的前后缀都纳入候选，
	 * 旧前缀即可被剥净。`stripPrefix` 自身还会并入「当前级别值 + 空串」，故此处只需提供跨模板的并集。
	 */
	strippableAffixes(): { prefixes: string[]; suffixes: string[] } {
		const prefixes = new Set<string>([""]);
		const suffixes = new Set<string>([""]);
		for (const tpl of this.templateStore.all()) {
			for (const level of Object.values(tpl.levels)) {
				prefixes.add(level.prefix);
				suffixes.add(level.suffix);
			}
		}
		return { prefixes: [...prefixes], suffixes: [...suffixes] };
	}

	/**
	 * M13：初始全量扫描。**必须走 HeadingIndex.loadInitial**（一次排序），不能循环调用 setFile
	 * （O((N·H)²) 退化，见 headingindex.ts）。按批让出主线程，避免大 vault 长时间阻塞 UI；
	 * 单文件读取失败静默跳过，不阻断整体扫描。
	 */
	private async buildInitialHeadingIndex(): Promise<void> {
		if (!this.headingSuggestOn()) {
			return;
		}
		const files = this.app.vault.getMarkdownFiles(); // 既有先例：main.ts 批量重编号同款取法
		const batch: Array<{ path: string; basename: string; content: string }> = [];
		for (let i = 0; i < files.length; i++) {
			const f = files[i];
			try {
				batch.push({
					path: f.path,
					basename: f.basename,
					content: await this.app.vault.cachedRead(f),
				});
			} catch {
				/* 单文件读取失败：跳过，不阻断整体扫描 */
			}
			if ((i + 1) % INITIAL_SCAN_BATCH_SIZE === 0) {
				await new Promise((resolve) => window.setTimeout(resolve, 0)); // 让出主线程
			}
		}
		this.headingIndex.loadInitial(batch);
		// 被链接次数要拿目标文件的索引条目比对锚点，故必须在索引建好之后统计。
		this.headingLinkCounts.clear();
		for (const f of files) {
			this.refreshHeadingLinkCounts(f.path);
		}
		if (this.headingIndex.isTruncated) {
			// 一次性告知，不做静默丢弃：默认开启的功能在超大 vault 下部分失效却不提示，
			// 用户会把它当 bug 报告。
			new Notice(this.messages().noticeHeadingIndexTruncated(this.headingIndex.size));
		}
	}

	/**
	 * 重算一个文件的出链对「标题被链接次数」的贡献（testplan Q31/Q34）。
	 * 链接取 metadataCache 的 `links`（正文里的 wikilink / Markdown 链接），目标文件按 Obsidian 自己的
	 * 解析规则（`getFirstLinkpathDest`）定位；元数据缓存不可用时静默跳过。
	 */
	private refreshHeadingLinkCounts(path: string): void {
		const cache = this.app.metadataCache as Partial<MetadataCache> | undefined;
		const links = (cache?.getCache?.(path)?.links ?? []).map((l) => l.link);
		const keys = resolveLinkedHeadingKeys(
			links,
			(linkpath) =>
				linkpath === ""
					? path
					: (cache?.getFirstLinkpathDest?.(linkpath, path)?.path ?? null),
			(p) => this.headingIndex.entriesOf(p),
		);
		this.headingLinkCounts.setSource(path, keys);
	}

	/** M13：单文件增量索引（新建/修改后调用）。读取失败静默忽略，下次 modify 事件会重试。 */
	private async indexSingleFile(f: TFile): Promise<void> {
		if (!this.headingSuggestOn()) {
			return;
		}
		try {
			if (this.headingIndex.setFile(f.path, f.basename, await this.app.vault.cachedRead(f))) {
				this.scheduleVcDictionaryWrite(); // 只在标题真的变了时（Q48）
			}
		} catch {
			/* 忽略：下次 modify 事件会重试 */
		}
	}

	/**
	 * M13：与 scheduleRenumber 同构的按文件去抖，独立维护——覆盖「编辑器已改但尚未落盘」的
	 * 新鲜度窗口（vault.on("modify") 只在落盘后才触发）：用户刚打完一个新标题，几秒内就能搜到。
	 */
	private scheduleHeadingIndexUpdate(
		editor: Editor,
		info: MarkdownView | MarkdownFileInfo,
	): void {
		const file = info.file;
		if (!file || !this.headingSuggestOn()) {
			return;
		}
		const path = file.path;
		const existing = this.headingIndexTimers.get(path);
		if (existing !== undefined) {
			window.clearTimeout(existing);
		}
		const timer = window.setTimeout(() => {
			this.headingIndexTimers.delete(path);
			if (info.file?.path !== path) {
				return; // 与 scheduleRenumber 同一条 J15 教训：该叶子已切到别的文件，本轮作废
			}
			const changed = this.headingIndex.setFile(
				path,
				file.basename ?? linkBasename(path),
				editor.getValue(),
			);
			if (changed) {
				this.scheduleVcDictionaryWrite(); // 正文打字不再推后 VC 同步（Q48）
			}
		}, this.settings.debounceDelay); // 复用已有防抖延迟设置，不新增设置项
		this.headingIndexTimers.set(path, timer);
	}

	/**
	 * M13：标题有变化后安排 VC 侧更新（testplan Q48，2026-10-18 用户实测「改了标题接着打字，VC 里还挂着旧标题」）。
	 *
	 * 两件事、两个节奏，都是**不重置**的定时：已经在等的不再往后推，到点时读当时最新的索引——原先每次编辑都把
	 * 3 秒计时重置，只要不停手 3 秒就永远不同步；且正文打字也会触发，等于一直在推。
	 * - VC 内存（{@link syncVcMemory}）：{@link VC_MEMORY_SYNC_MS}，便宜（只换本插件那部分词），要快；
	 * - 词典文件（{@link writeVcDictionaryFile}）：{@link VC_DICTIONARY_THROTTLE_MS}，文件随 iCloud 等同步整个上传，慢一点。
	 * 调用方只在标题真的变了（`setFile` 返回 true、删除、改名）时调；「不联动」时完全不生成 / 维护。
	 */
	private scheduleVcDictionaryWrite(): void {
		if (this.settings.vcIntegrationMode === "off" || !this.headingSuggestOn()) {
			return;
		}
		if (this.vcMemoryTimer === null) {
			this.vcMemoryTimer = window.setTimeout(() => {
				this.vcMemoryTimer = null;
				void this.syncVcMemory(this.buildVcDictionary().json);
			}, VC_MEMORY_SYNC_MS);
		}
		if (this.vcDictionaryTimer === null) {
			this.vcDictionaryTimer = window.setTimeout(() => {
				this.vcDictionaryTimer = null;
				void this.writeVcDictionaryFile(this.buildVcDictionary());
			}, VC_DICTIONARY_THROTTLE_MS);
		}
	}

	/** 清掉两个待执行的 VC 同步定时（切回「不联动」、关闭建议、卸载时）。 */
	private clearVcSyncTimers(): void {
		for (const key of ["vcMemoryTimer", "vcDictionaryTimer"] as const) {
			const timer = this[key];
			if (timer !== null) {
				window.clearTimeout(timer);
				this[key] = null;
			}
		}
	}

	/** 把当前索引（剔除套话标题）生成 VC 词典 JSON。 */
	private buildVcDictionary(): ReturnType<typeof buildVcDictionaryJson> {
		// 链接文本按 Obsidian 的规则：文件名唯一写文件名，重名写路径（Q47；词典不知道将来插在哪篇笔记里，
		// 故以空源路径求，重名一律写完整路径）。
		const linktextOf = (e: HeadingIndexEntry): string => {
			const f = this.app.vault.getAbstractFileByPath(e.path);
			return f instanceof TFile
				? this.app.metadataCache.fileToLinktext(f, "", true)
				: e.basename;
		};
		return buildVcDictionaryJson(this.headingIndex.eligibleEntries(), linktextOf);
	}

	/**
	 * M13：把当前索引全量写成 VC 词典并同步进 VC 内存（开启联动、启动同步时用；平时走 {@link scheduleVcDictionaryWrite}）。
	 */
	private async writeVcDictionary(): Promise<void> {
		const dict = this.buildVcDictionary();
		await this.writeVcDictionaryFile(dict);
		await this.syncVcMemory(dict.json);
	}

	/**
	 * 写词典文件。**内容未变不写盘**（1.0.27 轻量改进）：词典在 .obsidian 内、随 iCloud 等同步整个 vault，
	 * 每次全量重写都会触发整文件重新上传。写失败静默，下次标题变化会重试。
	 */
	private async writeVcDictionaryFile(
		dict: ReturnType<typeof buildVcDictionaryJson>,
	): Promise<void> {
		if (dict.json === this.lastVcDictionaryJson) {
			return;
		}
		this.lastVcDictionaryJson = dict.json;
		try {
			await this.app.vault.adapter.write(this.vcDictionaryFilePath(), dict.json);
		} catch {
			/* 写入失败静默忽略：下一次索引变更会重试 */
		}
		if (dict.truncated && !this.vcTruncationNoticed) {
			// 词典条数上限（20,000）截断：一次性告知，不做静默丢弃。
			this.vcTruncationNoticed = true;
			new Notice(this.messages().noticeVcDictionaryTruncated(dict.total));
		}
	}

	/** VC 不会自己重读词典文件：把它内存里本插件的那部分换成最新内容（Q45，只动本插件的词；内容未变不动）。 */
	private async syncVcMemory(json: string): Promise<void> {
		if (json === this.lastVcMemoryJson) {
			return;
		}
		const result = await replaceVcDictionaryWords(this.app, this.vcDictionaryFilePath(), json);
		if (result === "ok") {
			this.lastVcMemoryJson = json;
		}
	}

	/**
	 * M13（1.0.28）：启动后的 VC 词典同步——把词典文件重写为当前索引内容（格式已是 VC 要求的
	 * words 顶层），再调用 VC 的 reload 命令让 VC 重读。VC 插件可能晚于本插件加载（命令尚未
	 * 注册），按 2s 间隔重试 5 次；耗尽后静默放弃（词典文件本身已是最新，用户手动执行 reload
	 * 或重启 Obsidian 即生效，不打扰启动）。
	 */
	private async syncVcDictionaryAfterStartup(): Promise<void> {
		await this.writeVcDictionary();
		for (let attempt = 0; attempt < 5; attempt++) {
			const ok = await tryReloadVcDictionaries(this.app);
			if (ok) {
				return;
			}
			await new Promise((resolve) => window.setTimeout(resolve, 2000));
		}
	}

	/**
	 * 解析**当前活动 Markdown 文件**的标题列表，供设置面板的白名单实时命中预览使用（见
	 * SettingsTab 白名单编辑器）。无活动 Markdown 视图时返回空数组。
	 */
	currentFileHeadings(): Heading[] {
		const note = this.activeNoteForPreview();
		return note ? parseHeadings(note.content) : [];
	}

	/** 当前活动 Markdown 文件的路径（无活动视图时为 null），供设置面板的白名单预览取模板。 */
	currentFilePath(): string | null {
		return this.activeNoteForPreview()?.path ?? null;
	}

	/**
	 * 当前活动笔记的路径与实时内容，供设置面板的预览使用（1.2.2 模板编辑弹窗「当前笔记」预览、
	 * 白名单命中预览）。设置面板是模态层时 `getActiveViewOfType` 可能为 null，经
	 * {@link activeMarkdownContext} 回退查找；找不到返回 `null`。
	 */
	activeNoteForPreview(): { path: string; content: string } | null {
		const found = this.activeMarkdownContext();
		const path = found?.ctx.file?.path;
		if (!found || !path) {
			return null;
		}
		return { path, content: found.editor.getValue() };
	}

	/**
	 * 当前活动笔记的路径（1.2.2 路径规则表的「当前笔记圆点」用）：没有打开的编辑器时退回
	 * `getActiveFile()`，阅读视图里的笔记同样能标出命中的规则。
	 */
	activeNotePath(): string | null {
		return (
			this.activeNoteForPreview()?.path ?? this.app.workspace.getActiveFile?.()?.path ?? null
		);
	}

	/** 某模板的影响范围（1.2.2 模板卡片与编辑弹窗底部说明，testplan L41）。 */
	templateUsage(name: string): TemplateUsage {
		return summarizeTemplateUsage(
			this.settings.pathRules,
			this.app.vault.getMarkdownFiles().map((f) => f.path),
			name,
		);
	}

	/**
	 * 重命名模板，并同步更新 `data.json` 中引用该模板名的路径规则（见 spec.md §3.6/§3.8）。
	 *
	 * @returns 重命名是否成功（名称冲突、为空或为默认模板时失败）。
	 */
	async renameTemplate(oldName: string, newName: string): Promise<boolean> {
		const ok = await this.templateStore.rename(oldName, newName);
		if (ok) {
			let changed = false;
			const history = this.settings.templateHistory;
			if (history[oldName]) {
				history[newName] = history[oldName];
				delete history[oldName];
				changed = true;
			}
			for (const rule of this.settings.pathRules) {
				if (rule.template === oldName) {
					rule.template = newName;
					changed = true;
				}
			}
			if (changed) {
				await this.saveSettings();
			}
		}
		return ok;
	}

	/** 某模板的样式历史（最新在前）；没有则空数组。 */
	templateHistoryOf(name: string): TemplateSnapshot[] {
		return this.settings.templateHistory?.[name] ?? [];
	}

	/**
	 * 把某模板当前样式记进历史（M16，S21）。首次记录时若历史为空，调用方应先记「保存前」的样式再记新样式，
	 * 这样用户总能回到第一次编辑之前的样子。
	 */
	async recordTemplateStyle(name: string, style: TemplateStyle): Promise<void> {
		const history = (this.settings.templateHistory ??= {});
		history[name] = pushSnapshot(history[name] ?? [], style, Date.now());
		await this.saveSettings();
	}

	/** 模板被删除时清掉它的历史。 */
	async dropTemplateHistory(name: string): Promise<void> {
		if (this.settings.templateHistory?.[name]) {
			delete this.settings.templateHistory[name];
			await this.saveSettings();
		}
	}

	/**
	 * 在设置面板修改模板 / 路径规则后，立即对**所有已打开的 Markdown 文件**重新编号，使格式调整即时可见。
	 *
	 * **不走 `getActiveViewOfType`**：设置面板是模态层，打开时活动视图常不是 MarkdownView，
	 * `getActiveViewOfType(MarkdownView)` 会返回 `null` → 改模板后已编号文件不刷新（实测 bug）。
	 * 改为遍历 `getLeavesOfType("markdown")` 的全部打开叶子：每个仍走与自动触发一致的判定
	 * （{@link shouldAutoTrigger} + 按路径解析模板），全局开关关 / frontmatter `false` / 无可用模板时静默跳过。
	 */
	renumberActiveFile(): void {
		// 模板 / 规则变了：仅显示文件的编号也要跟着刷新（M14）。
		this.refreshVirtualViews();
		const leaves = this.app.workspace.getLeavesOfType("markdown");
		for (const leaf of leaves) {
			// getLeavesOfType("markdown") 的叶子视图即 MarkdownView（含 editor / file），鸭子类型取用。
			const view = leaf.view as unknown as {
				editor?: Editor;
				file?: { path: string; basename?: string } | null;
			};
			const editor = view.editor;
			const file = view.file;
			if (!editor || !file) {
				continue;
			}
			if (!this.shouldAutoWrite(editor.getValue(), file.path)) {
				continue;
			}
			const template = this.getTemplateForFile(file.path);
			if (!template) {
				continue;
			}
			if (this.guardForeignNumbering(file.path, editor.getValue())) {
				continue;
			}
			this.applyRenumber(editor, template, file);
		}
	}

	/**
	 * 打开文件即按当前生效模板自动重排（testplan J9，用户需求：改了路径规则所投模板 / 模板本身
	 * 的样式后，无需先手动编辑或跑命令，只要**打开**该路径下的文件就自动刷新为新格式）。
	 *
	 * 走与实时编辑一致的**自动路径**门控（{@link shouldAutoTrigger} + 按路径解析模板）——全局
	 * 开关关且非 fm:true、或 fm:false 时不动；无可用模板时静默跳过。`applyRenumber` 内容未变时
	 * 不发起事务，故已是最新格式的文件打开时是静默 no-op，不会给每次打开都添一条撤销记录。
	 *
	 * **迁移守卫提示的收起时机**（testplan J13）：函数最前面**无条件**收起「不是本次打开这个
	 * 文件」的守卫提示——不管后面几步是否提前 return（全局开关关 / 无模板等），用户已经切到别的
	 * 文件这件事本身就该让上一条提示消失，否则屏幕上会留一条指向另一篇笔记的孤儿提示，被读成
	 * 在说眼前这篇（1.0.19 真机反馈的症状之一）。
	 *
	 * ★ **判断依据是「这个文件的内容」，不是「编辑器缓冲区里的内容」**（1.0.21，第四轮真机反馈
	 * 才定位对，testplan J15）：`file-open` 触发时 Obsidian 已把 `view.file` 换成新文件，**但
	 * 编辑器里显示的还是上一篇**，而且实测**滞后不止一个事件循环**——1.0.20 试过推迟一个宏任务
	 * 再读，仍然拿到上一篇的内容。用户复现得很干净：a、b 正常，C 含外来编号，`a → C` 不弹
	 * （读到的是 a 的干净内容）、`C → b` 反而弹且没什么可清理（读到的是 C 的脏内容、却把提示挂在
	 * b 上）——**编辑器内容正好落后一个文件**。
	 *
	 * 故不再读编辑器，改用 `vault.cachedRead(file)`：它按 `TFile` 取该文件自己的内容，与编辑器
	 * 换没换到位**完全无关**，是时序无关的判据。这也正是用户提的诉求——「只检测当前打开的
	 * 文件，然后立马弹出提示」。
	 *
	 * **写入侧（真的重排）另外把关**：`applyRenumber` 必须通过编辑器写，所以只有在编辑器确实
	 * 已经显示这个文件、且其内容与刚读到的文件内容**一致**时才动手；不一致说明编辑器尚未换到位
	 * （或有未落盘改动），本轮跳过写入——**宁可这一轮不重排，也不能把 A 的编号写进 B**
	 * （1.0.20 记录的那个潜在数据损坏，这里才真正堵死）。用户随后的第一次编辑会经防抖路径补上。
	 */
	private renumberOnOpen(file: TFile): void {
		this.dismissGuardNoticeUnlessFor(file.path);
		void this.app.vault
			.cachedRead(file)
			.then((content) => {
				this.renumberOnOpenSettled(file, content);
			})
			.catch(() => {
				/* 读取失败：本轮不判断也不写入，交给后续编辑触发的防抖路径。 */
			});
	}

	/**
	 * {@link renumberOnOpen} 读到**该文件自己的内容**之后的实际动作。
	 *
	 * @param content `vault.cachedRead(file)` 的结果——权威、与编辑器换没换到位无关。
	 */
	private renumberOnOpenSettled(file: TFile, content: string): void {
		// 异步读盘期间用户可能又切走了：以「当前活动文件」为准，不是本次打开的这个就整轮作废。
		if (this.app.workspace.getActiveFile?.()?.path !== file.path) {
			return;
		}
		if (!this.shouldAutoWrite(content, file.path)) {
			this.guardVirtualForeignNumbering(file.path, content);
			return;
		}
		const template = this.getTemplateForFile(file.path);
		if (!template) {
			return;
		}
		// 守卫与提示都基于文件自身内容——这一步不碰编辑器，故不受换页时序影响。
		if (this.guardForeignNumbering(file.path, content)) {
			return;
		}
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view || view.file?.path !== file.path) {
			return; // 活动视图与本次打开的文件不一致（如后台/快速切换）时不强行处理。
		}
		const editor = view.editor;
		if (!editor || editor.getValue() !== content) {
			return; // 编辑器尚未换到位 / 有未落盘改动：本轮只判断不写入（见上方 JSDoc）。
		}
		this.applyRenumber(editor, template, view.file);
	}

	/**
	 * 迁移守卫（**仅自动路径**，testplan J10/J13/J14，见 spec.md §3.10 相邻讨论）：若本文件疑似含
	 * 外来编号且插件从未接触过它（{@link hasUnclaimedForeignNumbering}），跳过本次自动写入并提示
	 * 用户——否则会在外来编号前叠加本插件自己的编号（`## 1 红米` → `## 1 1 红米`），观感上与 bug
	 * 无异。**手动命令**（立即重新编号 / 清除编号 / 清理外来编号）不查此函数，绕过一切开关照常
	 * 执行，与既有「Renumber now 绕过一切开关」原则一致。
	 *
	 * **提示的可见性由 {@link showForeignNumberingGuardNotice} 统一裁决**（只为当前活动文件弹、
	 * 同一文件至多一条）——本函数每次命中都调用它，不在这里做「上次是不是同一个文件」之类的
	 * 推断：那种推断依赖调用方是谁（`file-open` / 防抖 / 批量刷新），而调用方恰恰不保证对应
	 * 用户眼前那篇。
	 *
	 * 内容已不再命中（用户自己清理干净、或跑过清理命令）时**主动收起**该文件那条提示，避免留下
	 * 一条已经不成立的告警。
	 *
	 * Notice 可点击（{@link showForeignNumberingGuardNotice}）：打开预览确认框逐条列出「现状 →
	 * 清理后」对照（J14）——清理命令与本守卫共享同一误伤面（如 `## 2024 总结`），无预览的一键执行
	 * 等于吃用户内容，不能做。
	 *
	 * @returns 是否命中守卫（命中即调用方应跳过本次 {@link applyRenumber}）。
	 */
	private guardForeignNumbering(path: string, content: string): boolean {
		if (!hasUnclaimedForeignNumbering(content)) {
			this.dismissGuardNotice(path);
			return false;
		}
		this.showForeignNumberingGuardNotice(path, content);
		return true;
	}

	/** 收起指定文件的守卫提示（若屏幕上那条正是它）。 */
	private dismissGuardNotice(path: string): void {
		if (this.activeGuardNotice?.path === path) {
			this.activeGuardNotice.notice.hide();
			this.activeGuardNotice = null;
		}
	}

	/** 收起守卫提示，除非它说的正是 `path`（用户切到别的文件时用）。 */
	private dismissGuardNoticeUnlessFor(path: string): void {
		if (this.activeGuardNotice && this.activeGuardNotice.path !== path) {
			this.activeGuardNotice.notice.hide();
			this.activeGuardNotice = null;
		}
	}

	/**
	 * 迁移守卫命中时弹出的可点击 Notice（testplan J14）：正文之外附一段可点击文字，点击后打开
	 * {@link openForeignNumberingCleanupModal} 的清理预览确认框。
	 *
	 * 用 `createFragment` 构造消息体——`Notice` 的 `message` 参数原生支持 `DocumentFragment`
	 * （Obsidian 官方 API），无需依赖 `noticeEl` 内部结构拼按钮。`duration` 传 0（不自动消失，
	 * 停留到用户点击或手动关闭）：默认几秒钟的自动消失时间不够用户看清并点击。
	 *
	 * `createFragment` 是 Obsidian 运行时注入的**全局函数**（`obsidian.d.ts` 声明在
	 * `declare global` 里，不是模块具名导出），故不出现在文件顶部的 `from "obsidian"` 导入列表——
	 * 与 `createEl`/`createDiv`/`createSpan` 同类，直接按全局标识符调用。`tests/dev_tests/obsidian-mock.ts`
	 * 在加载时把同名替身挂到 `globalThis`，供单测环境（无真实 Obsidian/DOM 运行时）下使用。
	 */
	private showForeignNumberingGuardNotice(path: string, content: string): void {
		// ① 只为用户当前正看着的文件发声（见 activeGuardNotice 注释）：防抖计时器可能在用户已经
		//    切走之后才到期，批量刷新更是遍历全部叶子——为看不见的文件弹提示，用户只会把它读成
		//    在说眼前这篇，点进去又发现「没什么可清理」（1.0.19 真机反馈的正是这条链路）。
		if (this.app.workspace.getActiveFile?.()?.path !== path) {
			return;
		}
		// ② 同一文件已有一条在屏幕上：不重建。Notice 是 duration:0 不自动消失的，用户在这个文件里
		//    持续打字会让防抖反复到期，每次都重建会闪烁、且把用户正要点的那条抽掉。
		if (this.activeGuardNotice?.path === path) {
			return;
		}
		this.activeGuardNotice?.notice.hide();

		const t = this.messages();
		// 1.2.2（testplan J24）：一句话带处数，「查看并清理」另起一行。处数 = 清理预览里默认勾选的
		// 「确定」条数（testplan J33），点进去看到的已选数与提示一致。
		const count = previewForeignNumberingCleanup(content).filter(
			(c) => c.tier === "sure",
		).length;
		// J26：全是「标题本身就是编号」（`# 第一章`）时清理框里没有可剥的条目，只说明原因、不给「查看并清理」。
		if (count === 0) {
			this.activeGuardNotice = {
				path,
				notice: new Notice(t.noticeNumberOnlyGuard(this.isVirtualFile(path)), 0),
			};
			return;
		}
		let link!: HTMLAnchorElement;
		const frag = createFragment((el) => {
			// 链接另起一行由 styles.css 的 `.ah-foreign-guard-link { display: block }` 负责。
			el.appendText(t.noticeForeignGuardCount(count, this.isVirtualFile(path)));
			link = el.createEl("a", {
				text: t.noticeForeignNumberingGuardAction,
				href: "#",
				cls: "ah-foreign-guard-link",
			});
		});
		const notice = new Notice(frag, 0);
		link.addEventListener("click", (evt) => {
			evt.preventDefault();
			this.dismissGuardNotice(path);
			this.openForeignNumberingCleanupModal(path);
		});
		this.activeGuardNotice = { path, notice };
	}

	/**
	 * 打开「疑似外来编号」清理预览确认框（testplan J14，迁移守卫 Notice 的点击入口）：按 `path`
	 * 在当前打开的 Markdown 叶子里重新定位实时编辑器与内容——不复用告警那一刻捕获的引用，因为
	 * Notice 常驻到用户点击（{@link showForeignNumberingGuardNotice} 的 `duration: 0`），期间内容
	 * 可能已变化，该叶子也可能已切换到别的文件。找不到（文件已不在任何标签页）则提示改为重新打开。
	 *
	 * 确认框逐条可勾选（testplan J17）：预览与「确认清理」执行复用同一份计算
	 * （{@link computeForeignCleanupPreview}），保证「用户看到的」与「实际发生的」逐条一致。「存疑」条目
	 * 默认不勾（testplan J33）。`stripOnly`：只剥不套模板——从「清除当前文件编号」的结果提示点进来时用，
	 * 那篇刚被暂停（testplan H23）。
	 */
	openForeignNumberingCleanupModal(path: string, stripOnly = false): void {
		const found = this.markdownContextForPath(path);
		if (!found) {
			new Notice(this.messages().noticeForeignGuardFileNotOpen);
			return;
		}
		const { editor, ctx } = found;
		const content = editor.getValue();
		const candidates = previewForeignNumberingCleanup(content);
		if (candidates.length === 0) {
			// 告警之后、点击之前用户已自行清理或改动内容，已无可清理项。
			new Notice(this.messages().noticeNoForeign);
			return;
		}
		new ForeignNumberingCleanupModal(
			this.app,
			this.messages(),
			candidates.map((c) => ({ lineIndex: c.lineIndex, before: c.before })),
			(keepLines) =>
				this.computeForeignCleanupPreview(content, path, keepLines, stripOnly).items,
			(keepLines) =>
				this.applyForeignCleanupSelection(editor, ctx, path, keepLines, stripOnly),
			{
				initialKeep: new Set(
					candidates.filter((c) => c.tier === "unsure").map((c) => c.lineIndex),
				),
				renumbers: this.cleanupRenumbers(path, stripOnly),
			},
		).open();
	}

	/**
	 * 计算「清理外来编号」确认框在给定勾选状态下的完整结果（testplan J17）：勾选（默认）的标题
	 * 剥掉外来编号后套用当前模板全新编号；取消勾选的保留原文，模板编号仍会照常叠加在前面（WJ +
	 * 前缀，观感为双重编号，与插件对"未接管标题"的既有语义一致，见 {@link hasUnclaimedForeignNumbering}
	 * 相邻讨论）。
	 *
	 * 确认框每次勾选变化、以及点击"确认清理"执行时都调用本函数——**同一份计算**，不会出现预览说
	 * 改 A、实际却改了 B 的落差。之所以要整份重算而不是零散拼接两种预先算好的文本，是因为白名单
	 * `subtree` 匹配依据标题文本判豁免：某条外来编号是否被清理会改变它自身乃至子孙标题是否被套用
	 * 编号，静态缓存两个变体没法正确反映这种联动。
	 *
	 * 笔记没命中模板（路径规则未覆盖 / 「不编号」）时只剥外来编号、不套模板——1.2.2 起编号维护 TAB 的
	 * 「清理非本插件编号」也走这个确认框（testplan L12），这时效果与同名命令一致。
	 */
	private computeForeignCleanupPreview(
		content: string,
		path: string,
		keepLines: ReadonlySet<number>,
		stripOnly = false,
	): { items: ForeignNumberingPreviewItem[]; finalContent: string } {
		const template = this.getTemplateForFile(path);
		const stripped = clearForeignNumberingContent(content, { keepLines });
		const { prefixes, suffixes } = this.strippableAffixes();
		// 仅显示文件（M14）：只剥手写编号，不写插件编号——编号由渲染器显示。没命中模板、只剥模式同理。
		const finalContent =
			template && this.cleanupRenumbers(path, stripOnly)
				? renumberContent(stripped, template, {
						strippablePrefixes: prefixes,
						strippableSuffixes: suffixes,
					})
				: stripped;
		const finalLines = finalContent.split("\n");
		const items = previewForeignNumberingCleanup(content).map((c) => ({
			...c,
			after: finalLines[c.lineIndex],
		}));
		return { items, finalContent };
	}

	/** 清理预览框确认后是否紧接着套模板编号（命中模板、非仅显示、非只剥模式）。 */
	private cleanupRenumbers(path: string, stripOnly: boolean): boolean {
		return !stripOnly && Boolean(this.getTemplateForFile(path)) && !this.isVirtualFile(path);
	}

	/**
	 * 清理 / 清除命令跳过了「存疑」条目时的结果提示（testplan J34 / H23）：`base` 之后补一句「另有 N 处看不准，
	 * 未动」与可点击的「检查…」，点开即清理预览框（存疑默认不勾）。没有存疑时只弹 `base`。
	 */
	private noticeWithUnsure(
		base: string | null,
		path: string | undefined,
		unsure: number,
		stripOnly: boolean,
	): void {
		const t = this.messages();
		if (unsure === 0 || !path) {
			if (base) {
				new Notice(base);
			}
			return;
		}
		let link!: HTMLAnchorElement;
		const frag = createFragment((el) => {
			// 原提示末尾的句号去掉再接后半句，免得读成「…即可恢复接管。；另有 …」（真机实测）。
			el.appendText(
				t.noticeForeignUnsureSkipped(
					unsure,
					base?.replace(/[。．.!！]\s*$/, "") ?? undefined,
				),
			);
			link = el.createEl("a", {
				text: t.noticeForeignUnsureAction,
				href: "#",
				cls: "ah-foreign-guard-link",
			});
		});
		const notice = new Notice(frag, 10000);
		link.addEventListener("click", (evt) => {
			evt.preventDefault();
			notice.hide();
			this.openForeignNumberingCleanupModal(path, stripOnly);
		});
	}

	/**
	 * 「清除当前文件编号」命令（**手动路径**，见 spec.md §3.10）：剥离当前文件所有标题的编号
	 * 前缀（全样式并集剥离器，独立于模板），以单一事务写回。绕过防抖与开关（与「立即重新编号」对称）。
	 *
	 * **1.0.15 起顺带暂停该文件**（spec.md §3.19，testplan H13）：此前本命令只取消当前那一个待处理
	 * 防抖计时器，下一次按键即重新 `scheduleRenumber` 把编号编回去——只要「全局自动编号」开着，
	 * 它**永远不可能产生持久效果**。故当该文件仍会被自动重编号时，把 frontmatter
	 * `obsidian-auto-headings: false` **并进同一事务**（一次撤销整体回退）。反之（全局关且非
	 * `fm:true`、或路径规则解析为「不编号」）不写——不为一个不存在的问题往用户文件里塞属性。
	 * 恢复走「立即重新编号」（{@link runImmediateRenumber}）。
	 */
	private runClearNumbering(editor: Editor, ctx: MarkdownView | MarkdownFileInfo): void {
		// 取消该文件的待处理防抖更新，避免清除后立即被重新编号。
		const path = ctx.file?.path;
		if (path) {
			const existing = this.debounceTimers.get(path);
			if (existing !== undefined) {
				window.clearTimeout(existing);
				this.debounceTimers.delete(path);
			}
		}

		const { prefixes, suffixes } = this.strippableAffixes();
		const oldContent = editor.getValue();
		let newContent = clearNumberingContent(oldContent, {
			strippablePrefixes: prefixes,
			strippableSuffixes: suffixes,
		});

		// 不带插件前缀的「存疑」标题原样留下，提示里给「检查…」入口（testplan H23）。
		const unsure = countUnsure(newContent);
		if (newContent === oldContent) {
			this.noticeWithUnsure(
				unsure ? null : this.messages().noticeNothingToClear,
				path,
				unsure,
				true,
			);
			return;
		}

		// 同文件内链先折进 newContent，随本次事务一并写回（见 foldSelfBacklinks）。
		const fold = this.foldSelfBacklinks(ctx.file, oldContent, newContent);
		newContent = fold.content;

		// 仅当该文件**确实**会被自动重编号时才暂停：门控与自动路径完全一致（够格触发 + 命中模板）。
		// 仅显示文件（M14）本就不会被写回编号，不暂停——写了 `fm:false` 反而会关掉它的虚拟显示。
		const pause =
			this.shouldAutoWrite(newContent, path) && this.getTemplateForFile(path)
				? planPauseFileSwitch(newContent)
				: null;
		const extra = pause ? [this.switchEditToChange(oldContent, pause)] : [];

		if (this.writeLineDiff(editor, oldContent, newContent, extra)) {
			// Backlink 同步：清除编号也改写了标题文本（去掉前缀），更新别处指向它的内部链接。
			// 传 newContent 而非编辑器现值：frontmatter 那几行不含标题，对快照（仅 level+text）无影响。
			this.syncAndSnapshot(ctx.file, newContent, fold.renames, fold.selfCount);
		}
		const m = this.messages();
		this.noticeWithUnsure(
			pause ? m.noticeClearedAndPaused : m.noticeCleared,
			path,
			unsure,
			true,
		);
	}

	/**
	 * 「清除本文件残留编号」命令（M14，spec §3.22「残留前缀」）：只剥本插件写入的前缀
	 * （{@link clearPluginNumberingContent}），手写编号不动、不写 `fm:false`；以单一事务写回，
	 * 并像其他清除一样同步别处指向这些标题的链接。
	 */
	runClearStaleNumbering(editor: Editor, ctx: MarkdownView | MarkdownFileInfo): void {
		const { prefixes, suffixes } = this.strippableAffixes();
		const oldContent = editor.getValue();
		let newContent = clearPluginNumberingContent(oldContent, {
			strippablePrefixes: prefixes,
			strippableSuffixes: suffixes,
		});
		const m = this.messages();
		if (newContent === oldContent) {
			new Notice(m.noticeNoStaleNumbering);
			return;
		}
		const fold = this.foldSelfBacklinks(ctx.file, oldContent, newContent);
		newContent = fold.content;
		if (this.writeLineDiff(editor, oldContent, newContent)) {
			this.syncAndSnapshot(ctx.file, newContent, fold.renames, fold.selfCount);
		}
		new Notice(m.noticeStaleCleared);
	}

	/**
	 * 「清理非本插件的标题编号」命令（**手动路径**，0.6.6，见 spec.md §3.10）：只剥**不含 WJ** 的
	 * 手写 / 外来编号（{@link clearForeignNumberingContent}），保留插件自己写的（带 WJ）编号；以单一
	 * 事务写回。绕过防抖与开关（与「清除当前文件编号」对称）。
	 */
	private runClearForeignNumbering(editor: Editor, ctx: MarkdownView | MarkdownFileInfo): void {
		const path = ctx.file?.path;
		if (path) {
			const existing = this.debounceTimers.get(path);
			if (existing !== undefined) {
				window.clearTimeout(existing);
				this.debounceTimers.delete(path);
			}
		}

		const oldContent = editor.getValue();
		let newContent = clearForeignNumberingContent(oldContent);
		// 只剥「确定」，「存疑」留给清理预览框（testplan J34）。
		const unsure = countUnsure(oldContent);

		if (newContent === oldContent) {
			this.noticeWithUnsure(
				unsure ? null : this.messages().noticeNoForeign,
				path,
				unsure,
				false,
			);
			return;
		}

		// 同文件内链先折进 newContent，随本次事务一并写回（见 foldSelfBacklinks）。
		const fold = this.foldSelfBacklinks(ctx.file, oldContent, newContent);
		newContent = fold.content;

		if (this.writeLineDiff(editor, oldContent, newContent)) {
			// Backlink 同步：清理外来编号也改写了标题文本，更新别处指向它的内部链接。
			this.syncAndSnapshot(ctx.file, newContent, fold.renames, fold.selfCount);
		}
		this.noticeWithUnsure(this.messages().noticeForeignCleared, path, unsure, false);
	}

	/**
	 * 「清理外来编号」确认框点击「确认清理」后的执行路径（testplan J17，逐条勾选驱动，见
	 * {@link ForeignNumberingCleanupModal}）：勾选的标题剥掉外来编号、取消勾选的原样保留原文——
	 * 两者随后都在**同一次点击、同一事务**里立即套用当前模板编号（{@link computeForeignCleanupPreview}），
	 * 不必等下一次防抖触发。
	 *
	 * 与既有全量命令 {@link runClearForeignNumbering} 是两条独立路径，互不影响：后者只剥离、不立即
	 * 套模板（留给下一次防抖自动补上），本方法是确认框专属的"立即生效"语义——写入后全文必含至少
	 * 一个 WJ，迁移守卫此后不会再对本文件命中（见 {@link hasUnclaimedForeignNumbering} 判定条件①），
	 * 不存在"取消勾选的几条下一轮又被拦一次"的问题。
	 */
	private applyForeignCleanupSelection(
		editor: Editor,
		ctx: MarkdownView | MarkdownFileInfo,
		path: string,
		keepLines: ReadonlySet<number>,
		stripOnly = false,
	): void {
		const existing = this.debounceTimers.get(path);
		if (existing !== undefined) {
			window.clearTimeout(existing);
			this.debounceTimers.delete(path);
		}

		const oldContent = editor.getValue();
		const preview = this.computeForeignCleanupPreview(oldContent, path, keepLines, stripOnly);
		let newContent = preview.finalContent;
		if (newContent === oldContent) {
			new Notice(this.messages().noticeNoForeign);
			return;
		}

		const fold = this.foldSelfBacklinks(ctx.file, oldContent, newContent);
		newContent = fold.content;

		if (this.writeLineDiff(editor, oldContent, newContent)) {
			this.syncAndSnapshot(ctx.file, newContent, fold.renames, fold.selfCount);
		}
		const cleanedCount = preview.items.filter((i) => !keepLines.has(i.lineIndex)).length;
		const keptCount = preview.items.length - cleanedCount;
		new Notice(this.messages().noticeForeignCleanupApplied(cleanedCount, keptCount));
	}

	/**
	 * 清除全库所有 Markdown 文件的编号前缀（见 spec.md §3.10「清除全库编号」按钮）。
	 * 由 SettingsTab 的 ClearVaultModal 在二次确认后调用。
	 *
	 * 改走批量通道 {@link batchRewrite}（1.2.0，testplan H8/H17）：已打开的文件在它的编辑器里以
	 * 事务改写（可在该编辑器里撤销，不读盘、不会被未落盘的改动覆盖），未打开的走 `vault.process`
	 * 原子读改写（不在撤销历史内，确认框已提示备份）。顺带同步指向这些标题的内链——同文件自
	 * 链接随主事务折叠，跨文件反链汇总为一条 Notice（{@link notifyBacklinkTotal}）。
	 */
	async clearAllVaultNumbering(turnOffAutoNumber = true): Promise<void> {
		// 默认先**持久关闭**「全局自动编号」（0.7.17，testplan H7；1.3.0 起确认框里有勾选项可不关，H20）：
		// 清完全库却留着开关开，一编辑又被编回去——「全开着却没一个被编号」不符合直觉。
		// 勾选 = 用户明确表态「现在不要编号」，故先关开关再清；想恢复时手动再开即可。
		if (turnOffAutoNumber && this.settings.autoNumber) {
			this.settings.autoNumber = false;
			await this.saveSettings();
			// 面板若开着，立即反映开关新状态（单测环境未挂设置面板，可选调用）。
			this.settingTab?.display();
		}
		// 临时压制自动编号（见 vaultClearInProgress），并取消全部待处理防抖——批量写回会触发
		// 已打开文件的 editor-change，不压制的话刚清掉的编号会被立刻编回去。完毕（含异常）恢复。
		// （开关已关后仍保留压制：frontmatter `true` 的文件不受全局开关约束，见 shouldAutoTrigger。）
		this.vaultClearInProgress = true;
		for (const timer of this.debounceTimers.values()) {
			window.clearTimeout(timer);
		}
		this.debounceTimers.clear();
		try {
			const { prefixes, suffixes } = this.strippableAffixes();
			const files = this.app.vault.getMarkdownFiles();
			let foreignFiles = 0;
			const r = await this.batchRewrite(files, (_file, content) => {
				// 只清插件写的编号，手写编号原样留下（testplan H24），提示里报篇数、指向逐篇清理。
				const cleared = clearNumberingContent(content, {
					strippablePrefixes: prefixes,
					strippableSuffixes: suffixes,
					keepForeign: true,
				});
				// 只数「确定」：只有 `30 秒版` 这类存疑标题的文件不算带手写编号。
				if (assessForeignNumbering(cleared).some((a) => a.tier === "sure")) {
					foreignFiles++;
				}
				return cleared;
			});
			const m = this.messages();
			new Notice(
				foreignFiles > 0
					? m.noticeClearedVaultForeign(r.changed, foreignFiles)
					: m.noticeClearedVault(r.changed),
			);
			await this.notifyBacklinkTotal(r.links);
		} finally {
			this.vaultClearInProgress = false;
			this.refreshVirtualViews(); // 清库期间暂停了虚拟显示（M14），结束后补一次。
		}
	}

	/**
	 * 「固化编号并交还所有权（全库）」（M12，见 spec.md §3.18，testplan H9–H12）。
	 * 由 SettingsTab 的 FreezeVaultModal 在二次确认后调用。
	 *
	 * 与 {@link clearAllVaultNumbering} 相反：**编号原样留下**（成为普通文本），只把插件的
	 * 所有权标记全部移除，并让插件停止接管。给「我喜欢现在的编号，但不想再被插件管着」
	 * 以及「准备卸载但要留住编号成果」的用户一条干净的离场路。
	 *
	 * **为什么是全文级剥离而不是只处理标题行**：`backlinks.ts` 的 `displayAnchor` 刻意把 WJ
	 * 写进 `[[file#⁠1 ⁠标题]]`（Obsidian 锚点解析按字节比对、不剥 WJ）。只剥标题行会让链接侧
	 * 仍带 WJ、与标题字节对不上，**全库内链集体断链**。两侧同步归零链接才继续可解析。
	 *
	 * **不可逆（对插件而言）**：按标记契约「无 WJ ⇒ 插件从未碰过」，固化之后插件自己也再认不出
	 * 那些编号是它写的。想恢复接管需先跑「清理非本插件的标题编号」——这条路由既有的
	 * {@link guardForeignNumbering} 兜着，不必新建机制。
	 *
	 * **不在 Obsidian 编辑历史内（vault.modify 无撤销），确认框已提示建议备份。**
	 *
	 * 改走批量通道 {@link batchRewrite}（1.2.0，testplan H8/H19）：已打开的文件走它的编辑器事务
	 * （可撤销、不读盘），未打开的走 `vault.process`。变换函数保持 `stripWordJoiners(content)`——
	 * 仍是**全文**剥离（标题与链接锚点两侧的 WJ 同时归零，见上文「为什么是全文级剥离」）；批量通道
	 * 顺带触发的 backlink 同步（{@link foldSelfBacklinks}/{@link syncBacklinksCounted}）在这里通常
	 * 是空操作——`linkAnchor` 判定改名时本就剥 WJ 比较，纯去 WJ 不构成「锚点变化」，链接侧的归零已由
	 * 逐文件全文剥离本身完成，两者不冲突。
	 */
	async freezeVaultNumbering(): Promise<void> {
		// 先落盘「已离场」再动文件：中途异常也不会留下「标记已剥、插件却还在编号」的坏状态
		// （那会立刻把普通文本编号叠成双重编号）。
		this.settings.retired = true;
		await this.saveSettings();
		this.settingTab?.display();

		this.vaultClearInProgress = true;
		for (const timer of this.debounceTimers.values()) {
			window.clearTimeout(timer);
		}
		this.debounceTimers.clear();
		try {
			const files = this.app.vault.getMarkdownFiles();
			const r = await this.batchRewrite(files, (_file, content) => stripWordJoiners(content));
			// 快照直接清空：插件已离场，改名表基线不再有意义（与清库的「刷新」不同）。
			this.headingSnapshots.clear();
			new Notice(this.messages().noticeFrozenVault(r.changed));
			await this.notifyBacklinkTotal(r.links);
		} finally {
			this.vaultClearInProgress = false;
			this.refreshVirtualViews(); // 已离场：让仅显示文件的编号随之消失（M14）。
		}
	}

	/** 恢复接管（撤销「已离场」状态）：只翻开关，不回写任何文件——编号已是普通文本，收不回来了。 */
	async resumeFromRetired(): Promise<void> {
		this.settings.retired = false;
		await this.saveSettings();
		this.settingTab?.display();
		new Notice(this.messages().noticeResumed);
	}

	/** 某条路径规则**按路径模式**命中的全部 Markdown 文件（批量重编号的作用域，M12/K16）。 */
	matchedMarkdownFiles(rule: PathRule): TFile[] {
		return this.app.vault.getMarkdownFiles().filter((f) => ruleMatches(rule.pattern, f.path));
	}

	/**
	 * 批量重编号（M12，testplan K16）：对 `rule` 路径模式命中的全部 Markdown 文件重编号，
	 * 由路径规则表格的行内按钮经确认对话框调用（见 `PathRules.ts`）。
	 *
	 * - **每个文件用它自己解析出的模板**（{@link getTemplateForFile}，与自动路径一致）——点根规则
	 *   的批量按钮不会把根模板强加给已被更具体子规则接管的文件；解析为「不编号」/无模板者跳过。
	 * - 跳过 frontmatter `false` 与含未接管外来编号的文件（{@link guardForeignNumbering} 同源判据）：
	 *   批量是一次作用于大量文件的操作，尊重文件级显式关闭与迁移守卫，不同于单文件手动命令的
	 *   「绕过一切开关」。
	 * - 已打开的文件走编辑器单一事务（可撤销，且避免 `vault.process` 读到未落盘编辑器内容的竞态，
	 *   见 {@link foldSelfBacklinks} 的根因说明）；未打开的走 `vault.process`（无撤销，确认框已提示）。
	 * - Backlink 同步照常（同文件内链折进主写回、跨文件改写），改写总数**汇总为一条** Notice
	 *   （{@link syncBacklinksCounted}），避免一次批量弹出几十条「已更新链接」。
	 */
	async batchRenumberRule(rule: PathRule): Promise<void> {
		const m = this.messages();
		const files = this.matchedMarkdownFiles(rule);
		if (files.length === 0) {
			new Notice(m.noticeBatchNoMatch);
			return;
		}
		const r = await this.renumberFiles(files);
		new Notice(m.noticeBatchDone(r.changed, r.unchanged, r.skipped));
		await this.notifyBacklinkTotal(r.links);
	}

	/**
	 * 规划一次路径规则变动引起的模式切换（M14，spec §3.22「切换模式」）：比较改动前后每个文件的有效
	 * 模式；「离开写入」的文件只保留**真有本插件编号**的（没有就不必问用户），内容取已打开编辑器里的
	 * 当前值（可能有未落盘的改动），否则 `cachedRead`。
	 */
	async planModeTransition(before: PathRule[], after: PathRule[]): Promise<ModeTransition> {
		const files = this.app.vault.getMarkdownFiles();
		const diff = diffNumberingModes(
			before,
			after,
			files.map((f) => f.path),
		);
		const editors = this.openEditorsByPath();
		const byPath = new Map(files.map((f) => [f.path, f]));
		const withNumbering = async (paths: string[]): Promise<string[]> => {
			const kept: string[] = [];
			for (const path of paths) {
				const file = byPath.get(path);
				const content =
					editors.get(path)?.getValue() ??
					(file ? await this.app.vault.cachedRead(file).catch(() => "") : "");
				if (hasPluginNumbering(content)) {
					kept.push(path);
				}
			}
			return kept;
		};
		return {
			toVirtual: await withNumbering(diff.toVirtual),
			toNone: await withNumbering(diff.toNone),
			toWrite: diff.toWrite,
		};
	}

	/**
	 * 执行模式切换的文件改写（**在新规则落盘之后**调用）：`clear` 只剥本插件写入的编号，`write` 对
	 * 「仅显示 → 写入」的文件立即编号。两者都走批量通道（含 backlink 同步），链接 Notice 汇总一次。
	 */
	async applyModeTransition(
		plan: ModeTransition,
		opts: { clear: boolean; write: boolean },
	): Promise<void> {
		const files = this.app.vault.getMarkdownFiles();
		const pick = (paths: string[]) => {
			const wanted = new Set(paths);
			return files.filter((f) => wanted.has(f.path));
		};
		const m = this.messages();
		let links = 0;
		const leaving = [...plan.toVirtual, ...plan.toNone];
		if (opts.clear && leaving.length > 0) {
			const r = await this.clearPluginNumberingInFiles(pick(leaving));
			if (r.changed > 0) {
				new Notice(m.noticeModeCleared(r.changed));
			}
			links += r.links;
		}
		if (opts.write && plan.toWrite.length > 0) {
			const r = await this.renumberFiles(pick(plan.toWrite));
			new Notice(m.noticeBatchDone(r.changed, r.unchanged, r.skipped));
			links += r.links;
		}
		await this.notifyBacklinkTotal(links);
	}

	/**
	 * 逐文件按各自解析的模板重编号（批量重编号与「仅显示 → 写入」的立即写入共用）。跳过：「不编号」、
	 * 无可用模板、仅显示文件、frontmatter `false`、未接管的外来编号（J10 守卫同源）。
	 */
	async renumberFiles(files: readonly TFile[]): Promise<BatchResult> {
		const { prefixes, suffixes } = this.strippableAffixes();
		return this.batchRewrite(files, (file, content) => {
			const template = this.getTemplateForFile(file.path);
			if (
				!template ||
				this.isVirtualFile(file.path) ||
				readFileSwitch(content) === false ||
				hasUnclaimedForeignNumbering(content)
			) {
				return null;
			}
			return renumberContent(content, template, {
				strippablePrefixes: prefixes,
				strippableSuffixes: suffixes,
			});
		});
	}

	/**
	 * 逐文件只剥本插件写入的编号（M14「写入 → 仅显示」切换，spec §3.22）：手写编号不动、不写 `fm:false`，
	 * 与重编号走同一对批量通道（含 backlink 同步）。
	 */
	async clearPluginNumberingInFiles(files: readonly TFile[]): Promise<BatchResult> {
		const { prefixes, suffixes } = this.strippableAffixes();
		return this.batchRewrite(files, (_file, content) =>
			clearPluginNumberingContent(content, {
				strippablePrefixes: prefixes,
				strippableSuffixes: suffixes,
			}),
		);
	}

	/**
	 * 批量改写的两条通道：已打开的文件走编辑器事务（可撤销，且不会被编辑器里未落盘的内容覆盖——
	 * 见 {@link foldSelfBacklinks} 的根因说明），未打开的走 `vault.process`（原子读改写）。
	 * `transform` 返回 `null` 表示跳过该文件。backlink Notice 交调用方汇总，避免一次弹出几十条。
	 */
	private async batchRewrite(
		files: readonly TFile[],
		transform: (file: TFile, content: string) => string | null,
	): Promise<BatchResult> {
		const editors = this.openEditorsByPath();
		const result: BatchResult = { changed: 0, unchanged: 0, skipped: 0, links: 0 };
		for (const file of files) {
			const editor = editors.get(file.path);
			const r = editor
				? await this.rewriteViaEditor(editor, file, transform)
				: await this.rewriteViaVault(file, transform);
			result[r.outcome]++;
			result.links += r.links;
		}
		return result;
	}

	/** 已打开的 Markdown 文件 → 其编辑器（批量改写优先走编辑器事务，不覆盖未落盘的改动）。 */
	private openEditorsByPath(): Map<string, Editor> {
		const editors = new Map<string, Editor>();
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view as unknown as {
				editor?: Editor;
				file?: { path: string } | null;
			};
			if (view.editor && view.file?.path) {
				editors.set(view.file.path, view.editor);
			}
		}
		return editors;
	}

	/** 已打开文件的改写通道：与 {@link applyRenumber} 同构，但 backlink Notice 交批量端汇总。 */
	private async rewriteViaEditor(
		editor: Editor,
		file: TFile,
		transform: (file: TFile, content: string) => string | null,
	): Promise<{ outcome: BatchOutcome; links: number }> {
		const oldContent = editor.getValue();
		const next = transform(file, oldContent);
		if (next === null) {
			return { outcome: "skipped", links: 0 };
		}
		const fold = this.foldSelfBacklinks(file, oldContent, next);
		const wrote = this.writeLineDiff(editor, oldContent, fold.content);
		this.headingSnapshots.set(file.path, snapshotHeadings(fold.content));
		const links = await this.syncBacklinksCounted(file, fold.renames, fold.selfCount);
		return { outcome: wrote ? "changed" : "unchanged", links };
	}

	/** 未打开文件的改写通道：`vault.process` 原子读改写（跳过时原样返回、不写入）。 */
	private async rewriteViaVault(
		file: TFile,
		transform: (file: TFile, content: string) => string | null,
	): Promise<{ outcome: BatchOutcome; links: number }> {
		// 结果经对象属性带出闭包（TS 的流分析不追踪闭包内赋值，直接用局部 let 会误判比较恒假）。
		const box: {
			outcome: BatchOutcome;
			renames: HeadingRename[];
			selfCount: number;
			content: string;
		} = { outcome: "unchanged", renames: [], selfCount: 0, content: "" };
		await this.app.vault.process(file, (content) => {
			const next = transform(file, content);
			if (next === null) {
				box.outcome = "skipped";
				return content;
			}
			const fold = this.foldSelfBacklinks(file, content, next);
			box.renames = fold.renames;
			box.selfCount = fold.selfCount;
			box.content = fold.content;
			box.outcome = fold.content === content ? "unchanged" : "changed";
			return fold.content;
		});
		if (box.outcome === "skipped") {
			return { outcome: "skipped", links: 0 };
		}
		this.headingSnapshots.set(file.path, snapshotHeadings(box.content));
		const links = await this.syncBacklinksCounted(file, box.renames, box.selfCount);
		return { outcome: box.outcome, links };
	}

	/**
	 * 取「当前活动 Markdown 文件」的编辑器与上下文，供设置面板**编号维护 TAB** 的单文件入口与
	 * 模板编辑弹窗的预览使用。设置面板是模态层，`getActiveViewOfType(MarkdownView)` 可能返回 `null`（testplan TPL-refresh 同源），
	 * 故回退到「按 `getActiveFile()` 在打开的 markdown 叶子里找同路径视图」（{@link markdownContextForPath}）。
	 * 找不到返回 `null`。
	 */
	activeMarkdownContext(): { editor: Editor; ctx: MarkdownFileInfo } | null {
		const direct = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (direct?.editor) {
			// 活动的是阅读视图、同一篇又在别的叶子里编辑着：改那个编辑器（S35 ②，见 markdownContextForPath）。
			const path = direct.file?.path;
			if (path && direct.getMode?.() === "preview") {
				const editing = this.markdownContextForPath(path);
				if (editing) {
					return editing;
				}
			}
			return { editor: direct.editor, ctx: direct };
		}
		const active = this.app.workspace.getActiveFile?.();
		if (!active) {
			return null;
		}
		return this.markdownContextForPath(active.path);
	}

	/**
	 * 在当前打开的全部 Markdown 叶子中按**路径**（而非「当前活动文件」）查找编辑器与上下文
	 * （testplan J14，供迁移守卫 Notice 点击时重新定位实时内容）。与 {@link activeMarkdownContext}
	 * 的区别：后者只关心「活动」文件，本函数不要求该文件处于活动标签页，只要它在任意已打开的
	 * 叶子里即可命中——Notice 常驻到用户点击，点击时活动标签页很可能已经切换到别的文件。
	 */
	markdownContextForPath(path: string): { editor: Editor; ctx: MarkdownFileInfo } | null {
		// 同一篇开在几个叶子里时**优先编辑视图**（S35 ②，2026-10-24 真机实测）：各叶子的编辑器各存一份缓冲，阅读视图的
		// 那份不含别的叶子里还没落盘的编辑；改它的话两边各自落盘，后存的盖掉先存的，有一边的改动会丢。
		let fallback: { editor: Editor; ctx: MarkdownFileInfo } | null = null;
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view as unknown as MarkdownFileInfo & {
				editor?: Editor;
				getMode?: () => string;
			};
			if (view.editor && view.file?.path === path) {
				if (view.getMode?.() !== "preview") {
					return { editor: view.editor, ctx: view };
				}
				fallback ??= { editor: view.editor, ctx: view };
			}
		}
		return fallback;
	}

	/** 本篇菜单入口（1.2.2–1.2.4 也在编号维护 TAB）：对当前活动文件执行「立即重新编号」；无活动 Markdown 文件时 Notice。 */
	renumberActiveNoteNow(): void {
		const found = this.activeMarkdownContext();
		if (!found) {
			new Notice(this.messages().noticeNoActiveFile);
			return;
		}
		this.runImmediateRenumber(found.editor, found.ctx);
	}

	/**
	 * 本篇菜单入口（1.2.2–1.2.4 也在编号维护 TAB）：对当前活动文件执行「清除本文件残留编号」。与同名命令一样只对仅显示笔记有意义
	 * （写入笔记清了下一次按键又会被编回去），其他笔记弹 Notice 说明。
	 */
	clearActiveFileStaleNumbering(): void {
		const found = this.activeMarkdownContext();
		if (!found) {
			new Notice(this.messages().noticeNoActiveFile);
			return;
		}
		if (!this.isVirtualFile(found.ctx.file?.path)) {
			new Notice(this.messages().noticeStaleNotVirtual);
			return;
		}
		this.runClearStaleNumbering(found.editor, found.ctx);
	}

	/**
	 * 当前活动文件入口（1.2.2–1.2.4 为编号维护 TAB 按钮，本篇菜单直接调 {@link openForeignNumberingCleanupModal}）：对当前活动文件「清理非本插件编号」——1.2.2 起先弹清理预览确认框逐条勾选
	 * （与迁移守卫 Notice 同一个框，testplan L12 / J14），确认后才改；无活动文件 / 无可清理项时 Notice。
	 * 同名命令仍是直接执行（{@link runClearForeignNumbering}）。
	 */
	reviewActiveFileForeignNumbering(): void {
		const found = this.activeMarkdownContext();
		const path = found?.ctx.file?.path;
		if (!found || !path) {
			new Notice(this.messages().noticeNoActiveFile);
			return;
		}
		this.openForeignNumberingCleanupModal(path);
	}

	/**
	 * 注册「复制编号大纲」「复制当前小节链接」两条命令（R 组，spec.md §A.11）。
	 * 拆成独立方法：纯 addCommand 接线，业务逻辑在 copycommands.ts；也让单测能在不跑完整
	 * onload() 的前提下单独调用、断言注册结果与回调行为。
	 */
	/**
	 * 「插入目录」：命令面板 + 编辑器右键菜单，在光标处插入带 `slider` 的 `ah-toc` 块（spec §3.25、testplan V68）。
	 * 需要编辑器焦点，阅读视图里不可用。
	 */
	private registerTocInsert(): void {
		const insert = (editor: Editor): void => {
			const cursor = editor.getCursor();
			const line = editor.getLine(cursor.line);
			editor.replaceSelection(tocInsertText(line.slice(0, cursor.ch), line.slice(cursor.ch)));
		};
		this.addCommand({
			id: "insert-toc",
			name: this.messages().cmdInsertToc,
			editorCallback: (editor) => insert(editor),
		});
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor) => {
				menu.addItem((item) =>
					item
						.setTitle(this.messages().cmdInsertToc)
						.setIcon("list")
						.onClick(() => insert(editor)),
				);
			}),
		);
	}

	private registerCopyCommands(): void {
		const t = this.messages();
		// 阅读视图也要可用，故用 checkCallback 而非要求编辑器焦点的 editorCallback。
		this.addCommand({
			id: "copy-numbered-outline",
			name: t.cmdCopyOutline,
			checkCallback: (checking) => {
				const found = this.activeMarkdownContext();
				const file = found?.ctx.file;
				if (!found || !file) {
					return false;
				}
				if (!checking) {
					void this.runCopyNumberedOutline(found.editor, file);
				}
				return true;
			},
		});
		// 需要光标位置，用 editorCheckCallback；光标在第一个标题之前（或文件没有标题）时命令
		// 从命令面板消失（R5）。
		this.addCommand({
			id: "copy-section-link",
			name: t.cmdCopySectionLink,
			editorCheckCallback: (checking, editor, ctx) => {
				const file = ctx.file;
				const heading = file
					? sectionHeadingAt(editor.getValue(), editor.getCursor().line)
					: null;
				if (!file || !heading) {
					return false;
				}
				if (!checking) {
					void this.runCopySectionLink(file, heading);
				}
				return true;
			},
		});
		// 同一小节的嵌入形态（`![[文件#标题]]`），门控与上一条相同。
		this.addCommand({
			id: "copy-section-embed",
			name: t.cmdCopySectionEmbed,
			editorCheckCallback: (checking, editor, ctx) => {
				const file = ctx.file;
				const heading = file
					? sectionHeadingAt(editor.getValue(), editor.getCursor().line)
					: null;
				if (!file || !heading) {
					return false;
				}
				if (!checking) {
					void this.runCopySectionLink(file, heading, "embed");
				}
				return true;
			},
		});
	}

	/**
	 * 「复制编号大纲」命令的执行体（R1–R3）：写入模式取标题所见文本，仅显示模式取虚拟编号
	 * （{@link virtualNumberingFor}），拼装逻辑见 {@link buildNumberedOutline}。没有标题时只提示、
	 * 不碰剪贴板；写剪贴板失败（权限受限等）时提示复制失败，不向上抛错。
	 */
	async runCopyNumberedOutline(editor: Editor, file: TFile): Promise<void> {
		const content = editor.getValue();
		const labels = this.virtualNumberingFor(file.path, content);
		const { text, count } = buildNumberedOutline(content, labels);
		const m = this.messages();
		if (count === 0) {
			new Notice(m.noticeNoHeadings);
			return;
		}
		try {
			await navigator.clipboard.writeText(text);
			new Notice(m.noticeOutlineCopied(count));
		} catch {
			new Notice(m.noticeCopyFailed);
		}
	}

	/**
	 * 「复制当前小节链接」命令的执行体（R4）：链接由 Obsidian 按用户的链接设置生成
	 * （`generateMarkdownLink`），锚点 / 别名口径见 {@link sectionLinkParts}。
	 */
	async runCopySectionLink(
		file: TFile,
		heading: Heading,
		variant: "link" | "embed" = "link",
	): Promise<void> {
		const { anchor, alias } = sectionLinkParts(heading);
		const m = this.messages();
		// 嵌入形态（`![[文件#标题]]`）：不带别名——wikilink 嵌入里 `|…` 的含义是尺寸，不是显示文字。
		let link = this.app.fileManager.generateMarkdownLink(
			file,
			"",
			"#" + anchor,
			variant === "embed" ? undefined : alias,
		);
		if (variant === "embed") {
			link = "!" + link.replace(/^!/, "").replace(/\|[^\]|]*\]\]$/, "]]");
		}
		try {
			await navigator.clipboard.writeText(link);
			const label = alias ?? stripWordJoiners(anchor);
			new Notice(
				variant === "embed"
					? m.noticeSectionEmbedCopied(label)
					: m.noticeSectionLinkCopied(label),
			);
		} catch {
			new Notice(m.noticeCopyFailed);
		}
	}

	async loadSettings(): Promise<void> {
		const data = ((await this.loadData()) ?? {}) as Record<string, unknown>;
		const fresh = await this.isFreshInstall(data);
		const merged = Object.assign(
			{},
			DEFAULT_SETTINGS,
			// 全新安装默认「仅显示」（M14，spec §3.22）；升级用户缺省 mode 仍按写入处理。
			// 只改内存、不在这里落盘：多设备同步时 data.json 可能还没到，等用户第一次改设置才写。
			{ pathRules: fresh ? freshInstallPathRules() : defaultPathRules() },
			data,
		) as Record<string, unknown>;
		// 迁移：历史字段 `enabled`（M2–M4）→ `autoNumber`（M5）。
		if (typeof data.enabled === "boolean" && typeof data.autoNumber !== "boolean") {
			merged.autoNumber = data.enabled;
		}
		delete merged.enabled;
		// pathRules 缺失 / 非数组时回退到默认（`/`→「默认」）。
		if (!Array.isArray(merged.pathRules)) {
			merged.pathRules = defaultPathRules();
		}
		// M14：规则的 mode 非法值删掉（缺省即写入）。
		normalizeRuleModes(merged.pathRules as PathRule[]);
		// language 缺失 / 非法（含旧版本无此字段）时回退到默认 `auto`。
		if (merged.language !== "auto" && !isLang(merged.language)) {
			merged.language = "auto";
		}
		// updateBacklinks 缺失 / 非布尔（含旧版本无此字段）时回退到默认 **true**（0.7.11 曝光度决策：
		// 1.0 头牌卖点默认开；显式设过 false 的用户不受影响）。首次说明标记缺失时视为未弹过。
		if (typeof merged.updateBacklinks !== "boolean") {
			merged.updateBacklinks = true;
		}
		if (typeof merged.backlinksIntroShown !== "boolean") {
			merged.backlinksIntroShown = false;
		}
		// 打字时建议标题链接（issue #10，spec §3.23）：全新安装默认关；没有该键的（1.0.26 以前装的）当年默认开 → 开。
		// 未发版评审构建的三档 `headingSuggestTrigger` 折算一次：只有「自动触发」算开。升级后的一次性改关见下方 VC 段之后。
		const reviewTrigger = data.headingSuggestTrigger;
		if (typeof data.headingLinkSuggestEnabled !== "boolean") {
			merged.headingLinkSuggestEnabled =
				reviewTrigger === "auto" || (reviewTrigger === undefined && !fresh);
		}
		delete (merged as { headingSuggestTrigger?: unknown }).headingSuggestTrigger;
		// 评审构建短暂有过「在右键菜单里显示开关」，已撤销（2026-10-24 用户定），旧键删掉。
		delete (merged as { headingSuggestInEditorMenu?: unknown }).headingSuggestInEditorMenu;
		// VC 联动默认不联动（不能因为基础功能默认开就顺带默认开联动，需用户在设置面板显式选择）。
		if (merged.vcIntegrationMode !== "manual" && merged.vcIntegrationMode !== "auto") {
			merged.vcIntegrationMode = "off";
		}
		// 一次性迁移（issue #10，2026-10-24 用户定）：升级到本版时统一改关，回到 Obsidian 的默认行为——1.2.4 及以前默认开，
		// data.json 里存的 true 分不清是「默认」还是「自己打开」，只能一刀切。例外：开着 VC 联动的保持原值（那是显式选择）。
		// 标记随下一次保存落盘；没落盘前重跑也只是再关一次，幂等。
		if (data.headingSuggestOffMigrated !== true) {
			if (merged.vcIntegrationMode === "off") {
				merged.headingLinkSuggestEnabled = false;
			}
			merged.headingSuggestOffMigrated = true;
		}
		// 迁移：`headingSuggestWhenVcActive`（1.0.29 起，「VC 启用时：让路 / 本插件优先」）自 1.2.4 移除——
		// 是否让路只看词典联动开没开（用户定的三种情况，spec §3.23），旧字段随迁移清理。
		delete (merged as { headingSuggestWhenVcActive?: unknown }).headingSuggestWhenVcActive;
		merged.templateHistory = sanitizeHistory(data.templateHistory);
		// 迁移：开关 `showOutlineNumbers`（1.2.0–1.2.1，大纲里显示仅显示模式的编号）自 1.2.2 移除，
		// 大纲编号固定开启（用户定：仅显示模式本就该处处看得到编号）；旧字段随迁移清理。
		delete merged.showOutlineNumbers;
		// 迁移：历史独立开关 `backlinkStandaloneTrigger`（0.7.8–1.0.8，CR-18）已并入 `updateBacklinks`
		// （1.0.9 起单开关全局生效，与是否命中编号模板无关）；旧字段不再读取，随迁移一并清理。
		delete merged.backlinkStandaloneTrigger;
		// 迁移：历史开关 `sanitizeClipboard`（1.0.10–1.0.15）自 1.0.16 移除——净化是插件的固有承诺
		// 而非可选项（spec §2.8「无开关」）。旧值一律不再读取：曾显式关掉的用户升级后同样恒净化，
		// 键随迁移删除，下次 saveSettings 即从 data.json 消失。
		delete merged.sanitizeClipboard;
		this.settings = merged as unknown as AutoHeadingsSettings;
		this.settings.debounceDelay = clampDebounceDelay(this.settings.debounceDelay);
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		this.refreshVirtualViews(); // 开关 / 规则 / retired 都可能改变仅显示文件该不该显示（M14）。
	}

	/**
	 * 让所有已打开的编辑器与阅读视图重算虚拟编号（M14，spec §3.22「渲染」）：编辑器 dispatch
	 * {@link virtualRefreshEffect}；阅读视图由 {@link VirtualReadingRenderer.refreshAll} 原地重新核对
	 * 每个已渲染的段落（隐藏着的阅读视图也照改，切过去时不会是旧编号）。取不到 CM6 实例时静默跳过。
	 */
	refreshVirtualViews(): void {
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view as unknown as {
				editor?: { cm?: { dispatch(spec: unknown): void } };
			};
			try {
				view.editor?.cm?.dispatch({ effects: virtualRefreshEffect.of(null) });
			} catch {
				/* 视图正在销毁等：跳过，不影响其他视图 */
			}
		}
		this.readingRenderer?.refreshAll();
		this.tocRenderer?.refreshAll();
		this.outlineDecorator?.refreshAll();
		this.publicNumbers?.notify(null);
	}

	/**
	 * 仅显示文件的外来编号提示（M14）：打开时若过半标题带手写编号（{@link isMostlyForeignNumbered}），
	 * 虚拟编号不会显示，弹与写入模式同一条可点击提示（文案换成仅显示版），点开可预览并清理——清理只剥
	 * 手写编号、不写插件编号（{@link computeForeignCleanupPreview}）。不满足时收起该文件的提示。
	 */
	private guardVirtualForeignNumbering(path: string, content: string): void {
		if (
			!this.isVirtualFile(path) ||
			!this.shouldAutoTrigger(content) ||
			!this.getTemplateForFile(path)
		) {
			return;
		}
		if (isMostlyForeignNumbered(content)) {
			this.showForeignNumberingGuardNotice(path, content);
		} else {
			this.dismissGuardNotice(path);
		}
	}

	/** 残留样式编号的悬停提示（M14，供渲染器调用）。 */
	staleTooltip(): string {
		return this.messages().virtualStaleTooltip;
	}

	/** 某文件 metadataCache 里的标题（文档顺序）；Quiet Outline 面板节点的下标指向这里（testplan V48）。 */
	cachedHeadings(path: string): HeadingCache[] | null {
		return this.app.metadataCache.getCache(path)?.headings ?? null;
	}

	/** 目录块落盘：用 `vault.process` 原子改写，`transform` 返回 `null` 表示校验没过、不改（spec §3.25）。 */
	async processFile(path: string, transform: (content: string) => string | null): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			return;
		}
		await this.app.vault.process(file, (data) => transform(data) ?? data);
	}

	/** 目录块复制成超链接时用：指向 `path#锚点` 的 `obsidian://open` 地址（spec §3.25）。 */
	headingUri(path: string, anchor: string): string {
		const vault = encodeURIComponent(this.app.vault.getName());
		return `obsidian://open?vault=${vault}&file=${encodeURIComponent(`${path}#${anchor}`)}`;
	}

	/** 目录块里点标题：打开 `path#锚点`（spec §3.25）。 */
	openHeadingLink(linkText: string, sourcePath: string, newLeaf: boolean): void {
		void this.app.workspace.openLinkText(linkText, sourcePath, newLeaf);
	}

	/** 阅读视图拿不到段落信息时读文件全文（M14 兜底）；不是 Markdown 文件或读失败返回 `null`。 */
	async readFileContent(path: string): Promise<string | null> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			return null;
		}
		try {
			return await this.app.vault.cachedRead(file);
		} catch {
			return null;
		}
	}

	/**
	 * data.json 被同步服务或外部程序改写（M14，spec §3.22「多设备同步竞态」）：重新载入设置。
	 * 典型场景：第二台设备在 data.json 同步到位之前加载插件、被当成新装而切到「仅显示」，
	 * 同步到位后这里把它拉回真实配置。
	 */
	async onExternalSettingsChange(): Promise<void> {
		await this.loadSettings();
		this.settingTab?.display();
		this.refreshVirtualViews();
	}

	/** 插件目录（`.obsidian/plugins/auto-headings`），templates/ 与 VC 词典都放在这里。 */
	private pluginDir(): string {
		return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
	}

	/**
	 * 是否全新安装（M14，spec §3.22「新装与升级」）：data.json 为空 **且** 插件目录下没有 templates/。
	 * 老用户可能从没改过设置（没有 data.json），但 1.3.0 及以前首次启用时一定建过 templates/default.json。
	 * 探测失败一律按升级处理——宁可保持老行为，也不把老用户误切到仅显示。
	 * 这条判据成立的前提是插件自己**不在加载时建 templates/**（`TemplateStore` 懒建，testplan V5 / V78），
	 * 且第一次建目录前先落盘 data.json（V79）。
	 */
	private async isFreshInstall(data: Record<string, unknown>): Promise<boolean> {
		if (Object.keys(data).length > 0) {
			return false;
		}
		try {
			return !(await this.app.vault.adapter.exists(`${this.pluginDir()}/templates`));
		} catch {
			return false;
		}
	}

	/**
	 * 实时编辑触发（**自动路径**）：常规编号路径（{@link shouldAutoTrigger} + 模板命中）或
	 * Backlink 独立触发路径（{@link shouldBacklinkStandaloneTrigger}，CR-18）**至少一条**够格
	 * 才安排该文件的防抖计时器；到期后再次校验资格，优先走常规编号路径（含其内置的 backlink
	 * 同步），本轮未处理（无模板命中 / 不够格自动触发编号）时才尝试独立触发——避免同一次改动被
	 * 处理两遍。计时器以文件路径为单位互相独立。
	 */
	private scheduleRenumber(editor: Editor, info: MarkdownView | MarkdownFileInfo): void {
		const file = info.file;
		if (!file) {
			return;
		}
		const content = editor.getValue();
		if (!this.shouldAutoWrite(content, file.path) && !this.shouldBacklinkStandaloneTrigger()) {
			return; // 两条路径都不够格：不安排任何更新。
		}

		const path = file.path;
		const existing = this.debounceTimers.get(path);
		if (existing !== undefined) {
			window.clearTimeout(existing);
		}

		const timer = window.setTimeout(() => {
			this.debounceTimers.delete(path);
			// 该叶子在这 300ms 内已切到别的文件（同一个 MarkdownView / Editor 实例会被复用来
			// 显示新文件）：本轮整个作废（1.0.20，testplan J15）。否则会拿新文件的内容去跑
			// 「安排这轮时那个文件」的逻辑——轻则为看不见的文件弹提示，重则把编号写错文件。
			if (info.file?.path !== path) {
				return;
			}
			// IME 组合中（拼音尚未上屏，J8）：不写回，顺延一个防抖周期再试。
			if (this.imeComposing) {
				this.scheduleRenumber(editor, info);
				return;
			}
			// 计时器到期时再次校验（其间用户可能改了开关或 frontmatter）。
			const value = editor.getValue();
			// 仅显示文件（M14）在此不写，落到下方的 backlink 独立同步分支。
			if (this.shouldAutoWrite(value, path)) {
				const template = this.getTemplateForFile(path);
				if (template) {
					if (!this.guardForeignNumbering(path, value)) {
						// 同文件分屏共用防抖，最后的 editor-change 可能来自后台同步（#12）。
						// 到期时优先用活动编辑器提交事务并保护它的光标；只在同文件、同内容的
						// 编辑视图间切换，避免误写正在切换文件的缓冲区（J15）。
						const active = this.app.workspace.getActiveViewOfType(MarkdownView);
						const target =
							active?.file?.path === path &&
							active.editor !== editor &&
							active.getMode?.() !== "preview" &&
							active.editor?.getValue() === value
								? active.editor
								: editor;
						// 自动路径**才**保护光标所在行（J11）：手动命令与打开/改模板即时重排都要整文
						// 重排，否则「立即重新编号」会漏掉光标那一行、打开文件时首行标题永远编不上。
						this.applyRenumber(target, template, file, {
							protectLine: target.getCursor?.()?.line,
						});
					}
					return; // 常规路径本轮已处理（或命中外来编号守卫暂缓）：不再尝试独立触发。
				}
			}
			// 常规编号路径本轮未处理（无可用模板 / 不够格自动触发编号）：尝试 Backlink 独立触发
			// （CR-18，见 spec.md §3.12）——只同步链接，从不写入编号前缀。
			if (this.shouldBacklinkStandaloneTrigger()) {
				this.applyBacklinkStandaloneSync(editor, file);
			}
		}, this.settings.debounceDelay);

		this.debounceTimers.set(path, timer);
	}

	/**
	 * Backlink 独立触发是否应进行（CR-18，见 spec.md §3.12「独立于编号模板的触发」）：**不**要求
	 * {@link getTemplateForFile} 命中——即便文件无可用模板、或全局自动编号关闭且该文件未 frontmatter
	 * 强制开启，只要 `updateBacklinks` 开着，仍应检测标题文本改写并同步引用链接（1.0.9 起单开关
	 * 全局生效，不再需要额外的独立触发 opt-in）。
	 *
	 * **1.0.15 起不再因 frontmatter `false` 退出**（testplan I8）：`fm:false` 的含义收窄为「该文件
	 * 不自动**编号**」，与「改名不断链」正交——后者是全局能力，任何时候都该同步。这条收窄是必要的：
	 * 自 1.0.15 起「清除当前文件编号」会写 `fm:false` 来真正止住重编号（{@link runClearNumbering}），
	 * 若链接同步跟着停，等于用一次清除编号换掉了插件的第一价值。要彻底静默请关 `updateBacklinks`。
	 *
	 * 清除全库进行中同样压制（`vaultClearInProgress`）：批量写回会触发已打开文件的 `editor-change`，
	 * 不压制的话每个文件都会被独立触发放大处理一遍。
	 */
	private shouldBacklinkStandaloneTrigger(): boolean {
		if (!this.settings.updateBacklinks) {
			return false;
		}
		return !this.vaultClearInProgress;
	}

	/**
	 * Backlink 独立触发路径的实际执行（CR-18）：**跳过 `renumberContent`**，只复用既有
	 * `headingSnapshots` 快照基线判断"标题文本是否改写"（{@link foldSelfBacklinks} 内部对照基线，
	 * 传入的 `oldContent`/`newContent` 相同不影响改名判定），命中即走同文件内链折叠写回；无论本轮
	 * 是否检出改名，末尾都无条件调用 {@link syncAndSnapshot}——与 {@link applyRenumber} 对称，既
	 * 播种/刷新快照基线（首次触发时该文件可能还没有基线，见文件打开事件），也同步别的引用文件。
	 * 本方法从不写入任何编号前缀。
	 */
	private applyBacklinkStandaloneSync(editor: Editor, target: LinkTarget): void {
		const content = editor.getValue();
		const fold = this.foldSelfBacklinks(target, content, content);
		this.writeLineDiff(editor, content, fold.content); // 仅同文件内链折叠需要写回，编号本身不变。
		this.syncAndSnapshot(target, fold.content, fold.renames, fold.selfCount);
	}

	/**
	 * 「立即重新编号」命令（**手动路径**，见 spec.md §3.1）：绕过防抖、绕过「全局自动编号」开关
	 * 与 frontmatter `false`，仅受「能否命中模板」约束；命中不到模板时弹 Notice 反馈。
	 *
	 * **1.0.15 起顺带恢复接管**（spec.md §3.19，testplan H15）：若该文件的 frontmatter 开关正是
	 * `false`，本命令在同一事务里把它移除——与「清除当前文件编号」的暂停构成对称闭环。只认
	 * `false`，`true`（文件级强制 opt-in）不在本命令管辖范围内。
	 */
	runImmediateRenumber(editor: Editor, ctx: MarkdownView | MarkdownFileInfo): void {
		// 若有待处理的实时更新，先取消，避免随后重复触发。
		const path = ctx.file?.path;
		if (path) {
			const existing = this.debounceTimers.get(path);
			if (existing !== undefined) {
				window.clearTimeout(existing);
				this.debounceTimers.delete(path);
			}
		}

		const template = this.getTemplateForFile(path);
		if (!template) {
			// 区分「路径设为不编号」与「未匹配任何规则」（K15）：前者是用户的明确配置，不该提示成后者。
			const m0 = this.messages();
			new Notice(
				this.resolvesToNoNumbering(path) ? m0.noticeNoNumberingRule : m0.noticeNoRule,
			);
			return;
		}
		if (this.isVirtualFile(path)) {
			// 仅显示文件（M14，spec §3.22）：手动命令也不写文件，只刷新显示并说明原因。
			this.refreshVirtualViews();
			new Notice(this.messages().noticeVirtualModeFile);
			return;
		}

		const m = this.messages();
		const content = editor.getValue();
		const resume = planResumeFileSwitch(content);
		let changed = this.applyRenumber(editor, template, ctx.file, {
			extraChanges: resume ? [this.switchEditToChange(content, resume)] : [],
		});
		// 实时预览会**整笔丢弃**删除 frontmatter 行的编辑器事务（2026-10-23 真机实测，Obsidian 1.14.4：只插入不受影响，
		// 所以「清除即暂停」正常；删一行、删整块都被拒，且同一事务里的编号也一起丢了——用户看到「已重新编号，并恢复」
		// 却什么都没变）。拒绝是同步的：事务后内容原封不动即判为被拒，退回两步——先只写编号，再经官方
		// `processFrontMatter` 删掉暂停键。代价是撤销要按两次；源码模式与单测仍是一步到位。
		if (resume && editor.getValue() === content) {
			changed = this.applyRenumber(editor, template, ctx.file);
			void this.writeSwitchViaFrontMatter(ctx, null);
		}
		new Notice(
			resume ? m.noticeRenumberedAndResumed : changed ? m.noticeRenumbered : m.noticeNoChange,
		);
	}

	/**
	 * 经官方 `processFrontMatter` 改单文件开关：`false` = 暂停；`null` = 删掉暂停键（只删值为 `false` 的）。
	 * 实时预览拒绝删改 frontmatter 行的编辑器事务时的退路（见 {@link runImmediateRenumber}）。
	 * 先让视图落盘：`processFrontMatter` 改的是磁盘上的文件，编辑器里刚写的改动还没存的话会被它的内容盖掉。
	 */
	private async writeSwitchViaFrontMatter(
		ctx: MarkdownView | MarkdownFileInfo,
		value: false | null,
	): Promise<void> {
		const file = ctx.file;
		if (!(file instanceof TFile)) {
			return;
		}
		try {
			await (ctx as { save?: () => Promise<void> }).save?.();
			await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
				if (value === false) {
					fm[SWITCH_KEY] = false;
				} else if (fm[SWITCH_KEY] === false) {
					delete fm[SWITCH_KEY];
				}
			});
		} catch {
			/* 写失败：正文改动已写入，开关没变——再点一次即可 */
		}
	}

	/**
	 * 「这篇不编号」（本篇菜单，及命令「开关当前笔记的自动编号」切到关；spec §3.24，testplan S30 / S31）：写
	 * `obsidian-auto-headings: false` 并剥掉这篇里**本插件写的**编号（带 WJ；手写编号不动——与命令「清除当前文件编号」的
	 * 全样式剥离不同）；指向这些标题的链接随之同步。
	 *
	 * **刻意分两笔、先属性后剥离**：用户想留编号文字时按一次 Ctrl+Z 只退回剥离，属性仍是「不编号」（= 冻结现状）。
	 * 2026-10-23 真机实测：并成一笔的话撤销会连属性一起退回，又被自动编号接管。剥离那笔带独立的 `origin`，免得 CM6
	 * 把两笔相邻改动（属性块紧挨首个标题时）并进同一个撤销组。
	 *
	 * 实时预览拒绝写属性那笔时（删改 frontmatter 行，见 {@link runImmediateRenumber}）退回 `processFrontMatter`，
	 * 等编辑器同步到新属性后再剥。
	 *
	 * @returns `false` 表示这篇没在任何编辑器里打开，调用方只写属性。
	 */
	async pauseNoteAndStripNumbering(path: string): Promise<boolean> {
		const found = this.markdownContextForPath(path);
		if (!found) {
			return false;
		}
		const { editor, ctx } = found;
		const pending = this.debounceTimers.get(path);
		if (pending !== undefined) {
			window.clearTimeout(pending);
			this.debounceTimers.delete(path);
		}
		const before = editor.getValue();
		const pause = planPauseFileSwitch(before);
		if (pause) {
			this.writeLineDiff(editor, before, before, [this.switchEditToChange(before, pause)]);
			if (editor.getValue() === before) {
				await this.writeSwitchViaFrontMatter(ctx, false);
				for (let i = 0; i < 20 && readFileSwitch(editor.getValue()) !== false; i++) {
					await new Promise((r) => window.setTimeout(r, 50)); // 等磁盘改动同步回编辑器
				}
			}
		}
		const { prefixes, suffixes } = this.strippableAffixes();
		const oldContent = editor.getValue();
		let newContent = clearPluginNumberingContent(oldContent, {
			strippablePrefixes: prefixes,
			strippableSuffixes: suffixes,
		});
		const fold = this.foldSelfBacklinks(ctx.file, oldContent, newContent);
		newContent = fold.content;
		if (
			this.writeLineDiff(editor, oldContent, newContent, [], undefined, "auto-headings.strip")
		) {
			this.syncAndSnapshot(ctx.file, newContent, fold.renames, fold.selfCount);
		}
		return true;
	}

	/**
	 * 按行比较 `oldContent`/`newContent`，把有变化的行合并进**单一** `editor.transaction` 写回。
	 * 抽出复用点：清除编号 / 清理外来编号 / 编号写入 / Backlink 独立触发（{@link applyBacklinkStandaloneSync}）
	 * 四处都要「整文件按行 diff 后单一事务写回」，逻辑完全一致，只是触发源不同——整文件重写永不
	 * 增删行，故按行索引逐行比较即可定位变化，多处行替换合并为一条撤销记录。
	 *
	 * @param extraChanges 额外并入本次事务的变更（目前仅 frontmatter 单文件开关的增删，见
	 * {@link switchEditToChange}）。它们**会**改变行数，故不能走上面的逐行比对，只能由调用方按
	 * 原文档坐标直接给出；CM6 的变更集一律相对原文档计算，与行替换互不干扰。
	 * @param selection 随本次事务显式设置的光标 / 选区（见 {@link cursorSelectionForEmptyHeading}）；
	 * 缺省时不覆盖，交给 CM6 按插入点做默认位置映射。
	 * @returns 是否实际发生了写入（无任何变更时为 `false`，不发起空事务）。
	 */
	private writeLineDiff(
		editor: Editor,
		oldContent: string,
		newContent: string,
		extraChanges: EditorChange[] = [],
		selection?: EditorRangeOrCaret,
		origin?: string,
	): boolean {
		const changes: EditorChange[] = [];
		if (newContent !== oldContent) {
			const oldLines = oldContent.split("\n");
			const newLines = newContent.split("\n");
			for (let i = 0; i < newLines.length; i++) {
				if (oldLines[i] !== newLines[i]) {
					changes.push(this.lineChange(i, oldLines[i], newLines[i]));
				}
			}
		}
		changes.push(...extraChanges);
		if (changes.length === 0) {
			return false;
		}
		editor.transaction(selection ? { changes, selection } : { changes }, origin);
		return true;
	}

	/**
	 * 把一行的新旧文本折算成**只覆盖真正变化的那一段**的变更（掐掉两端的公共前后缀），而不是
	 * 整行替换。
	 *
	 * **为什么必须最小化**（1.0.23）：自 `preserveCursorLineTrailingSpace` 不再整行冻结起，光标
	 * 所在行会在用户正敲字时被改写。整行替换的变更范围**覆盖光标位置**，CM6 无从知道光标该落在
	 * 替换文本的哪里，只能甩到一端——用户正在行尾打字，光标却被扔走，这是换一种形式的「抢键盘」。
	 * 编号前缀落在行首、用户光标通常在行尾，掐掉公共后缀后变更范围与光标天然不重叠，位置映射
	 * 自然保住（也顺带缩小了 J6 「编号写回不该移动光标/打乱选区」的暴露面）。
	 *
	 * 边界只有一处需要当心：切点不能落在代理对（surrogate pair）中间——emoji 标题很常见，从中间
	 * 切开会产生半个码位的坐标。故两端切点各回退一格避开。文本内容本身不受影响：无论切在哪，
	 * 「公共前缀 + 中段 + 公共后缀」拼回来都逐字节等于新行。
	 */
	lineChange(line: number, oldLine: string, newLine: string): EditorChange {
		const max = Math.min(oldLine.length, newLine.length);
		let head = 0;
		while (head < max && oldLine[head] === newLine[head]) {
			head++;
		}
		// 回退避免切在代理对中间（高位代理后面必须跟着它的低位）。
		if (head > 0 && isHighSurrogate(oldLine.charCodeAt(head - 1))) {
			head--;
		}
		let tail = 0;
		while (
			tail < max - head &&
			oldLine[oldLine.length - 1 - tail] === newLine[newLine.length - 1 - tail]
		) {
			tail++;
		}
		if (tail > 0 && isLowSurrogate(oldLine.charCodeAt(oldLine.length - tail))) {
			tail--;
		}
		return {
			from: { line, ch: head },
			to: { line, ch: oldLine.length - tail },
			text: newLine.slice(head, newLine.length - tail),
		};
	}

	/**
	 * 把 {@link SwitchEdit}（整行级的插入 / 替换 / 删除）翻译成一条编辑器变更。
	 *
	 * 删除到文件末尾时无法用「下一行的第 0 列」表示终点（那一行不存在），改用最后一行的行尾坐标夹紧。
	 */
	private switchEditToChange(oldContent: string, edit: SwitchEdit): EditorChange {
		const lines = oldContent.split("\n");
		const text = edit.lines.length > 0 ? `${edit.lines.join("\n")}\n` : "";
		const endLine = edit.startLine + edit.removedLines;
		const to =
			endLine < lines.length
				? { line: endLine, ch: 0 }
				: { line: lines.length - 1, ch: lines[lines.length - 1].length };
		return { from: { line: edit.startLine, ch: 0 }, to, text };
	}

	/**
	 * 用给定模板对编辑器执行一次重新编号，并以**单一事务**写回变化的行。
	 *
	 * 本方法只做「剥旧前缀 + 按模板写新前缀」的机械动作，**不**再判定开关 / frontmatter / 模板命中
	 * （这些由调用方按自动 / 手动路径分别判定，见 {@link scheduleRenumber} / {@link runImmediateRenumber}）。
	 *
	 * @param target 当前文件（用于 Backlink 同步取反向链接 / basename）；缺省则不同步链接。
	 * @param opts `protectLine` 见 {@link preserveLine}（仅自动路径传）；`extraChanges` 并入同一
	 * 事务的额外变更（目前仅「立即重新编号」顺带移除 frontmatter 暂停开关）。
	 * @returns 是否实际写入了改动。
	 */
	private applyRenumber(
		editor: Editor,
		template: Template,
		target?: LinkTarget | null,
		opts: { protectLine?: number; extraChanges?: EditorChange[] } = {},
	): boolean {
		const oldContent = editor.getValue();

		const { prefixes, suffixes } = this.strippableAffixes();
		let newContent = renumberContent(oldContent, template, {
			strippablePrefixes: prefixes,
			strippableSuffixes: suffixes,
		});
		// 光标所在行保护**必须在折叠自链接之前**：保护改动的是最终落盘内容，改名表与快照都得基于
		// 它算，否则会据一份并未真正写入的内容去改写内链 / 记快照。
		if (opts.protectLine !== undefined) {
			newContent = this.preserveCursorLineTrailingSpace(
				oldContent,
				newContent,
				opts.protectLine,
			);
		}
		// 同文件内链先折进 newContent，随本次事务一并写回（见 foldSelfBacklinks）；即便编号本身
		// 未变（M14 纯文本改名）也要折，写回时的行级 diff 会自然识别出这一变化并写回。
		const fold = this.foldSelfBacklinks(target, oldContent, newContent);
		newContent = fold.content;
		const cursor = editor.getCursor?.();
		const selection = this.cursorSelectionForEmptyHeading(
			oldContent,
			newContent,
			opts.protectLine,
			cursor?.line === opts.protectLine ? cursor?.ch : undefined,
		);
		const changed = this.writeLineDiff(
			editor,
			oldContent,
			newContent,
			opts.extraChanges,
			selection,
		);
		// Backlink 同步 + 快照刷新：**即便本轮编号没改动任何行也要做**（M14）——用户可能在上个
		// 同步点之后改了标题正文（编号不变），只有对照快照基线才看得见这类改名。
		this.syncAndSnapshot(target, newContent, fold.renames, fold.selfCount);
		return changed;
	}

	/**
	 * 把用户在光标所在行**刚敲下、尚未敲完**的行尾空白补回 `newContent`——「别在用户正敲字的那一
	 * 行下手」。
	 *
	 * **动机**（testplan J11）：`stripPrefix` 会把标题文本的行尾空白归一化掉（`strip.ts` 的
	 * `\s+$`，这是幂等所必需的）。但自动路径此前没有任何光标守卫，用户在标题末尾敲一个空格、
	 * 停顿超过防抖时长，那个空格就被静默吃掉，接着打的字直接贴上去——观感是插件在跟自己抢键盘。
	 *
	 * **保护手段的演进**：
	 * 1. 1.0.15 初版把光标所在行的改动**整行**剔出事务，等光标移开后的下一次触发再补。
	 * 2. 1.0.23 一度改为「层级相对快照变了就不冻结」，想让改标题层级能立刻生效——真机反馈证明
	 *    不够，同版内即被换掉。
	 * 3. **1.0.23 最终彻底换掉冻结这个手段**：只把行尾空白补回去，其余照常写入。
	 *
	 * 换掉的理由是前两版**都在用整行冻结去解决一个只关乎行尾空白的问题**，代价是"该编的号也不
	 * 编"，而解除冻结依赖的「光标移开后的下一次触发」根本不成立——移动光标**不触发任何事件**
	 * （自动路径只挂 `editor-change`），用户必须再编辑一次才会补上。真机反馈的两种症状同源：
	 * 改层级后等不到新编号（层级判据挡住了这一种）、**新敲出的标题不编号除非按 Enter**
	 * （层级判据挡不住：新增标题会让标题数量相对快照变化，逐位对照的前提被打破而走保守分支）。
	 *
	 * 现在的判据不再需要任何快照或历史推断——**只看这一行现在有没有用户刚敲的行尾空白**：有就补
	 * 回去，编号照常写。幂等性天然成立：补回后的行与上一轮落盘内容逐字节相同，下一轮算出同样结果
	 * 即无改动可写；光标移开后那一轮不再补，空白按既有归一化规则清掉。
	 *
	 * 与 {@link writeLineDiff} 的最小范围改写配套——编号前缀落在行首、用户光标在行尾，两处互不
	 * 重叠，本轮写入不会打断用户正在敲的位置。
	 *
	 * 返回值随后被 {@link syncAndSnapshot} 用作快照基线，所以快照记的始终是**真正落盘的内容**，
	 * 不会因为「算出来改了、实际没写」而在下一轮识别出一个幻影改名（行尾空白不进快照——
	 * {@link parseHeadings} 的 `text` 字段本就去尾空白，故补回空白也不会造成幻影改名）。
	 */
	private preserveCursorLineTrailingSpace(
		oldContent: string,
		newContent: string,
		line: number,
	): string {
		const oldLines = oldContent.split("\n");
		const newLines = newContent.split("\n");
		// 整文重排永不增删行；行数不一致说明前提被打破，此时不做保护（宁可少保护，不可错位）。
		if (line < 0 || line >= newLines.length || oldLines.length !== newLines.length) {
			return newContent;
		}
		const trailing = /\s+$/.exec(oldLines[line])?.[0];
		if (!trailing) {
			return newContent; // 用户没在这行留下行尾空白 → 无需干预。
		}
		// 编号前缀以不可见的 WORD_JOINER 哨兵收尾（标题文本为空时，它就是这一行字面上的最后一个
		// 字符，见 {@link buildPrefix}）。直接 `endsWith` 会被这个哨兵挡住、误判成"新内容没有这段
		// 行尾空白"而重复补一份，叠成两个空格——去掉尾部哨兵后再比较，只看真正的可见字符
		// （用户实机反馈，2026-08-10，testplan J21）。
		const visibleTail = newLines[line].replace(new RegExp(`${WORD_JOINER}+$`), "");
		if (visibleTail.endsWith(trailing)) {
			return newContent; // 本轮压根没动这行的行尾 → 无需干预。
		}
		newLines[line] += trailing;
		return newLines.join("\n");
	}

	/**
	 * 光标所在行若被本轮重排为**刚生成、标题仍为空**的编号标题行（如快捷键刚把空行 / 半成品行
	 * 转成标题），显式把光标钉在该行末尾（编号写完之后），不再交给 CM6 按插入点默认映射。
	 *
	 * **动机**（testplan J21，用户实机反馈，2026-08-10）：这种情形下新旧内容在该行的差异是**纯
	 * 追加**——旧内容整体是新内容的前缀（`## ` → `## 1.1 `），{@link lineChange} 算出的插入点与
	 * 光标恰好落在同一坐标。CM6 对"插入点=光标位置"的默认关联是**光标留在插入文本之前**，于是
	 * 编号写完后光标反倒卡在数字前面，用户接着打的字会插到编号中间。
	 *
	 * 只在"标题仍为空"时介入——已有标题正文的行，用户光标通常在正文末尾、插入点在其前，CM6 的
	 * 默认映射本就正确（{@link lineChange} 头部注释所述），不需要（也不该）覆盖，以免打断正在
	 * 编辑中间位置的用户光标。
	 *
	 * 判定"标题仍为空"不依赖模板细节：{@link buildPrefix} 永远以不可见的 WORD_JOINER 收尾、紧接
	 * 标题正文；标题为空时它就是整行字面上的最后一个字符，`text.endsWith(WORD_JOINER)` 因此是与
	 * 模板前缀 / 后缀 / 分隔符风格无关的通用判据。
	 *
	 * @returns 该行本轮无变化、非标题、或标题已有正文时返回 `undefined`（不覆盖光标）；否则返回
	 * 落在该行末尾的插入符选区，供 {@link writeLineDiff} 随写回事务一并设置。
	 */
	private cursorSelectionForEmptyHeading(
		oldContent: string,
		newContent: string,
		protectLine: number | undefined,
		cursorCh?: number,
	): EditorRangeOrCaret | undefined {
		if (protectLine === undefined) {
			return undefined;
		}
		const oldLines = oldContent.split("\n");
		const newLines = newContent.split("\n");
		if (
			protectLine < 0 ||
			protectLine >= newLines.length ||
			oldLines.length !== newLines.length
		) {
			return undefined;
		}
		if (oldLines[protectLine] === newLines[protectLine]) {
			return undefined; // 该行本轮未变，不干预用户当前光标/选区。
		}
		const heading = parseHeadings(newContent).find((h) => h.lineIndex === protectLine);
		if (!heading) {
			return undefined;
		}
		if (heading.text.endsWith(WORD_JOINER)) {
			return { from: { line: protectLine, ch: newLines[protectLine].length } };
		}
		// 已有正文、但编号**恰好插在光标处**（testplan J22：快捷键把一行文字变成标题时光标在正文开头）：
		// 同样会被 CM6 留在编号前面，挪到编号之后。光标在别处一律不动。
		if (cursorCh === undefined) {
			return undefined;
		}
		const change = this.lineChange(protectLine, oldLines[protectLine], newLines[protectLine]);
		const to = change.to ?? change.from;
		if (change.from.ch === cursorCh && to.ch === cursorCh && change.text.length > 0) {
			return { from: { line: protectLine, ch: cursorCh + change.text.length } };
		}
		return undefined;
	}

	/**
	 * 把「本次标题改写」引发的**同文件内链**（`[[#锚点]]` / `[[本文件#锚点]]`）改动直接折进
	 * `newContent`，随主编号 / 清除事务**一次性**写回（实修 spec.md §3.12 曾登记的已知限制）。
	 *
	 * **根因**：旧实现把「引用方=本文件自身」这一支也交给 {@link syncBacklinks} 的
	 * `vault.process` 处理——但 `vault.process` 读的是 vault 缓存 / 磁盘上的内容，而本文件此刻
	 * 正被编辑器持有、编号/清除事务尚未落盘。二者异步竞态：`vault.process` 读到旧内容、写回
	 * 覆盖掉刚发生的编号/清除，用户看到 Notice 提示成功但文件其实未变（切到别的文件再切回、
	 * 相当于给足时间落盘后重跑才会成功）。同文件的情形我们手上已经有 `newContent`（本次真正
	 * 要写回编辑器的内容），直接对它做字符串重写、随原 diff 一起进同一个 `editor.transaction`，
	 * 天然不涉及任何异步读盘，无竞态可言。
	 *
	 * @returns 折叠自链接后的最终内容；供 {@link syncAndSnapshot}/{@link syncBacklinks} 复用、避免
	 * 重算的改名表；本轮自链接命中数（并入最终「已更新 N 处链接」的 Notice 合计）。
	 * `updateBacklinks` 关 / 无 target / 无改名时原样返回 `newContent`。
	 */
	private foldSelfBacklinks(
		target: LinkTarget | null | undefined,
		oldContent: string,
		newContent: string,
	): { content: string; renames: HeadingRename[]; selfCount: number } {
		if (!this.settings.updateBacklinks || !target?.path) {
			return { content: newContent, renames: [], selfCount: 0 };
		}
		const baseline = this.headingSnapshots.get(target.path);
		const renames =
			(baseline ? computeSnapshotRenames(baseline, newContent) : null) ??
			computeHeadingRenames(oldContent, newContent);
		if (renames.length === 0) {
			return { content: newContent, renames: [], selfCount: 0 };
		}
		const basename = target.basename ?? linkBasename(target.path);
		const map = new Map(renames.map((r) => [r.from, r.to]));
		const result = rewriteBacklinksInContent(
			newContent,
			basename,
			true,
			map,
			buildAliasMap(renames),
		);
		return { content: result.content, renames, selfCount: result.count };
	}

	/**
	 * Backlink 同步的统一入口 + 快照维护（testplan M14，见 spec.md §3.12）：用本次写回后的内容
	 * 刷新快照，然后异步触发 {@link syncBacklinks} 同步**别的文件**（本文件自身已由调用方经
	 * {@link foldSelfBacklinks} 折进 `newContent`）。快照维护与 `updateBacklinks` 开关无关。
	 *
	 * @param renames {@link foldSelfBacklinks} 已算好的改名表，直接传给 {@link syncBacklinks} 复用。
	 * @param selfCount 本轮同文件内链命中数，并入最终 Notice 合计。
	 */
	private syncAndSnapshot(
		target: LinkTarget | null | undefined,
		newContent: string,
		renames: HeadingRename[],
		selfCount: number,
	): void {
		if (target?.path) {
			this.headingSnapshots.set(target.path, snapshotHeadings(newContent));
		}
		void this.syncBacklinks(target, renames, selfCount);
	}

	/**
	 * Backlink 同步（M7，见 spec.md §3.12）：标题文本改写后，更新**别的文件**里指向旧标题锚点的
	 * 内部链接。**仅在 `updateBacklinks` 开启时工作**（默认开）。改名表由调用方（
	 * {@link foldSelfBacklinks}）算好传入，本方法只负责反查引用方 + 写回，不重算。
	 *
	 * 用 {@link backlinkSourcePaths} 反查引用方 → 每个**别的**引用文件按是否已打开分流
	 * 写回（见 {@link syncBacklinksCounted} 的根因说明，testplan H18）——**跳过引用方=本文件自身**
	 * 的条目：那一支已经在 {@link foldSelfBacklinks} 里随主事务同步处理过，这里重复处理只会重新
	 * 引入「读盘覆盖未落盘编辑器内容」的竞态（同一份说明）。
	 *
	 * 防御性：反查以半公开 `getBacklinksForFile`（返回 `{data}` 包装）与公开 `resolvedLinks` 取并集，
	 * 前者缺失时靠后者，两者都拿不到时**静默降级**——绝不因链接同步失败而打断编号本身。
	 */
	private async syncBacklinks(
		target: LinkTarget | null | undefined,
		renames: HeadingRename[],
		selfCount: number,
	): Promise<void> {
		const total = await this.syncBacklinksCounted(target, renames, selfCount);
		await this.notifyBacklinkTotal(total);
	}

	/**
	 * {@link syncBacklinks} 的计数核心（不弹 Notice，返回改写的链接总数）：批量重编号（M12，
	 * testplan K16）与批量清除 / 固化（1.2.0，testplan H17–H19）逐文件调用本方法并**汇总成一条**
	 * Notice，避免一次批量弹出几十条「已更新链接」。
	 *
	 * **引用方已打开时走它的编辑器事务**（1.2.0，testplan H18）：与 {@link foldSelfBacklinks} 同源的
	 * 竞态——批量改写（清除全库 / 固化全库 / 模式切换 / 批量重编号）里 A、B 互相引用且都开着时，
	 * 若先改写了 A（编辑器事务，尚未落盘）、再因 B 的标题变化去同步 A 里指向 B 的链接，`vault.process`
	 * 读到的是 A 落盘前的旧内容，写回后把 A 刚完成的改写冲掉。改为对已打开的引用方取 `editor.getValue()`
	 * 现改现写、经 {@link writeLineDiff} 写回同一个编辑器：`rewriteBacklinksInContent` 只替换链接锚点
	 * 内的有界文本（wikilink 正则排除 `\n`、Markdown 目的地解析逐行清栈、写入锚点经 `stripIllegal`
	 * 折叠空白/换行）——不可能增删任何行，故按行对齐比较的 `writeLineDiff` 可以安全复用，不必另起一套
	 * 改写路径。未打开的引用方仍走 `vault.process` 原子读改写（无撤销，确认框已提示）。
	 */
	private async syncBacklinksCounted(
		target: LinkTarget | null | undefined,
		renames: HeadingRename[],
		selfCount: number,
	): Promise<number> {
		if (!this.settings.updateBacklinks || !target?.path || renames.length === 0) {
			return 0;
		}
		let total = selfCount;
		const map = new Map(renames.map((r) => [r.from, r.to]));
		const aliasMap = buildAliasMap(renames);
		const vault = this.app.vault;
		const basename = target.basename ?? linkBasename(target.path);
		const editors = this.openEditorsByPath();
		for (const sourcePath of this.backlinkSourcePaths(target)) {
			if (sourcePath === target.path) {
				continue; // 本文件自身已由 foldSelfBacklinks 随主事务处理，跳过避免竞态重复写。
			}
			const editor = editors.get(sourcePath);
			if (editor) {
				// 引用方正被打开：走它的编辑器，不读盘（见本方法上方的根因说明）。
				const old = editor.getValue();
				const result = rewriteBacklinksInContent(old, basename, false, map, aliasMap);
				if (result.count > 0) {
					this.writeLineDiff(editor, old, result.content);
				}
				total += result.count;
				continue;
			}
			const file = vault.getAbstractFileByPath(sourcePath);
			// 仅处理文件（instanceof 收窄，排除文件夹，商店审核要求勿用 as TFile 断言）。
			if (!(file instanceof TFile)) {
				continue;
			}
			await vault.process(file, (content) => {
				const result = rewriteBacklinksInContent(content, basename, false, map, aliasMap);
				total += result.count;
				return result.content;
			});
		}
		return total;
	}

	/**
	 * 反查链向 `target` 的引用文件（testplan M32，见 spec.md §3.12）：半公开的 `getBacklinksForFile`
	 * 与公开的 `metadataCache.resolvedLinks` **取并集**。后者覆盖只在属性（frontmatter）里引用的文件，
	 * 且在前者缺失 / 返回形状变化时照样可用；两者都拿不到时返回空（静默降级，不打断编号）。
	 */
	private backlinkSourcePaths(target: LinkTarget): string[] {
		// 半公开 API：官方类型未声明 getBacklinksForFile，以「可选方法」的结构化形状收窄（非 any）。
		const mc = this.app.metadataCache as MetadataCache & {
			getBacklinksForFile?: (file: LinkTarget) => unknown;
		};
		const sources = new Set<string>();
		if (typeof mc.getBacklinksForFile === "function") {
			const data = backlinkMap(mc.getBacklinksForFile(target));
			for (const sourcePath of data?.keys() ?? []) {
				if (typeof sourcePath === "string") {
					sources.add(sourcePath);
				}
			}
		}
		const resolved: unknown = mc.resolvedLinks;
		if (resolved && typeof resolved === "object") {
			for (const [sourcePath, dests] of Object.entries(resolved)) {
				if (
					dests &&
					typeof dests === "object" &&
					Object.prototype.hasOwnProperty.call(dests, target.path)
				) {
					sources.add(sourcePath);
				}
			}
		}
		return [...sources];
	}

	/**
	 * Backlink 改写总数的统一 Notice 出口：单文件路径由 {@link syncBacklinks} 调用，批量重编号
	 * 汇总后调用一次。`total ≤ 0` 时静默。
	 */
	private async notifyBacklinkTotal(total: number): Promise<void> {
		if (total <= 0) {
			return;
		}
		const m = this.messages();
		new Notice(m.noticeBacklinksUpdated(total));
		// 首次实际改写别的文件时，弹一次较长的说明（默认开的曝光度配套，0.7.11）：说清改了什么、
		// 改动不在被改文件的撤销历史内、以及在哪里关闭。只弹一次并持久化。
		if (!this.settings.backlinksIntroShown) {
			this.settings.backlinksIntroShown = true;
			await this.saveSettings();
			new Notice(m.noticeBacklinksIntro, 12000);
		}
	}
}

/** Backlink 同步所需的最小目标文件形状（真实为 Obsidian `TFile`，测试可传同形对象）。 */
interface LinkTarget {
	path: string;
	basename?: string;
}

/** UTF-16 高位代理（代理对的前一半），见 `lineChange` 的切点回退。 */
function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

/** UTF-16 低位代理（代理对的后一半），见 `lineChange` 的切点回退。 */
function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * 从半公开 `getBacklinksForFile` 的返回值提取反链 Map（适配两种形状：裸 `Map`，或
 * `{ data: Map }` 包装）；形状不符时返回 undefined，调用方静默降级。
 */
function backlinkMap(raw: unknown): Map<unknown, unknown> | undefined {
	if (raw instanceof Map) {
		return raw as Map<unknown, unknown>;
	}
	if (raw && typeof raw === "object") {
		const data = (raw as { data?: unknown }).data;
		if (data instanceof Map) {
			return data as Map<unknown, unknown>;
		}
	}
	return undefined;
}

/** 从文件路径取 basename（去目录与 `.md` 后缀），用作 `TFile.basename` 缺失时的回退。 */
function linkBasename(path: string): string {
	const last = path.split("/").pop() ?? path;
	return last.replace(/\.md$/i, "");
}

/**
 * 把 DOM 选区各 Range 的内容序列化为 HTML 字符串——阅读模式原生默认复制会同时写入富文本，
 * 我们接管后照样提供（剥 WJ 后），复制到 Word 等富文本目标不丢格式（spec.md §2.8 copy/cut 端）。
 */
function renderSelectionHtml(doc: Document, selection: Selection): string {
	// 特意保留 doc.createElement（而非 createEl 助手）：容器从不挂进任何可见 DOM，doc 形参
	// 是纯粹为单测可注入而设——单测环境无真实 DOM/Obsidian 运行时，也没有全局 createEl
	// （见 obsidian-mock.ts），换掉会让 clipboard.test.ts「阅读模式路径」的 mock doc 落空。
	// obsidianmd/prefer-create-el 对此按下不表：分离节点不追加到任何父节点，规则的适用前提
	// （应挂到 Obsidian 管理的 DOM 树）本就不成立。
	const container = doc.createElement("div");
	for (let i = 0; i < selection.rangeCount; i++) {
		container.appendChild(selection.getRangeAt(i).cloneContents());
	}
	return container.innerHTML;
}
