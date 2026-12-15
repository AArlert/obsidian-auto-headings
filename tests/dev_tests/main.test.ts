/**
 * Layer 2 集成测试：`main.ts` 的**触发层**（防抖 / 单一事务写回 / 双层开关 + frontmatter 门控 /
 * 自动 vs 手动两条生效路径 / 按路径解析模板 / 设置面板改模板后即时重排）。
 *
 * 经 `vitest.config.ts` 的 `obsidian` 别名（→ `obsidian-mock.ts`）加载真正的 `AutoHeadingsPlugin`，
 * 用一个**假编辑器**（记录事务次数 + 应用整行替换）和 **vitest 假定时器**驱动其触发方法，断言可观察行为。
 *
 * 对应 doc/testplan.md **J 类**（J1–J5、J7）与 **I 类**（I1/I2/I3/I4/I6/I7：双层开关 + frontmatter
 * ON 强制 + 手动绕过 + 无路径规则命中）。`window.setTimeout` 由 `globalThis.window = globalThis` +
 * 假定时器提供（源码用 `window.setTimeout` 调度防抖）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AutoHeadingsPlugin from "../../src/main";
import { DEFAULT_TEMPLATE, WORD_JOINER, type Template } from "../../src/numbering";
import { NO_NUMBERING_TEMPLATE, type PathRule } from "../../src/pathrules";
import { HeadingIndex } from "../../src/headingindex";
import { NoteEntry } from "../../src/noteentry";
import { TEMPLATE_KEY } from "../../src/frontmatter";
import { Menu, Modal, Notice, TFile as MockTFile, type MockCommand } from "./obsidian-mock";

/** 编辑器坐标。 */
interface Pos {
	line: number;
	ch: number;
}

/** 假编辑器：持有按行切分的文本，记录 `transaction` 调用次数（用于「单一事务」断言）。 */
class FakeEditor {
	private lines: string[];
	/** `transaction` 被调用的次数。一次完整重排应只产生 **1** 次事务。 */
	txnCount = 0;
	/** 最近一次事务的变更清单，供断言写回范围（J19：最小范围改写，不整行替换）。 */
	lastChanges: Array<{ from: Pos; to?: Pos; text: string }> = [];
	/** 最近一次事务显式带的选区（J21：空标题行编号后光标应落在编号之后）；未带则为 `undefined`。 */
	lastSelection: { from: Pos; to?: Pos } | undefined;
	/** 光标位置。默认 `-1` 行 = 不在任何行上，使既有用例不触发「光标所在行保护」（J11）。 */
	private cursor: Pos = { line: -1, ch: 0 };

	constructor(text: string) {
		this.lines = text.split("\n");
	}

	getValue(): string {
		return this.lines.join("\n");
	}

	/** 模拟**用户**编辑（直接替换全文，不计入插件事务数）。 */
	setValue(text: string): void {
		this.lines = text.split("\n");
	}

	getCursor(): Pos {
		return this.cursor;
	}

	getLine(n: number): string {
		return this.lines[n];
	}

	/** 把光标放到某行（J11：模拟「用户正停在这一行敲字」）。 */
	setCursor(line: number, ch = 0): void {
		this.cursor = { line, ch };
	}

	/**
	 * 施加一次事务。整文重排的 change 都是「整行替换」，但自 1.0.15 起同一事务里还可能夹带
	 * **会改变行数**的 frontmatter 增删（清除即暂停 / 重新编号即恢复），逐行赋值已不够用。
	 * 故按**原文档**坐标折算成绝对偏移、从后往前施加——与 CM6 变更集的语义一致。
	 */
	transaction(tx: {
		changes: Array<{ from: Pos; to?: Pos; text: string }>;
		selection?: { from: Pos; to?: Pos };
	}): void {
		this.txnCount++;
		this.lastChanges = tx.changes;
		this.lastSelection = tx.selection;
		const offset = (p: Pos) => {
			let o = 0;
			for (let i = 0; i < p.line; i++) {
				o += this.lines[i].length + 1;
			}
			return o + p.ch;
		};
		const sorted = [...tx.changes].sort((a, b) => offset(b.from) - offset(a.from));
		let out = this.getValue();
		for (const c of sorted) {
			const from = offset(c.from);
			out = out.slice(0, from) + c.text + out.slice(c.to ? offset(c.to) : from);
		}
		this.lines = out.split("\n");
		// 真实 Obsidian/CM6 会真的把光标挪到显式给定的 selection——这里同步一份，
		// 让测试能直接用 getCursor() 断言最终落点，不必都去翻 lastSelection。
		if (tx.selection) {
			this.cursor = tx.selection.from;
		}
	}
}

/** 被测插件的内部/私有面（运行时存在，TS 私有不阻止访问）。 */
interface PluginInternals {
	settings: {
		autoNumber: boolean;
		debounceDelay: number;
		pathRules: PathRule[];
		language: "auto" | "zh" | "en";
		updateBacklinks: boolean;
		backlinksIntroShown?: boolean;
		/** M13：打字时建议标题链接。 */
		headingLinkSuggestEnabled: boolean;
		/** M13：VC 联动模式（默认 "off"）。 */
		vcIntegrationMode: "off" | "manual" | "auto";
	};
	templateStore: {
		getDefault(): Template;
		all(): Template[];
		get(name: string): Template | undefined;
		has(name: string): boolean;
	};
	getTemplateForFile(path: string | undefined | null): Template | null;
	/** 「清除全库编号」进行中标志（见 spec.md §3.10），M24 直接置位模拟并发场景，绕开真实异步时序。 */
	vaultClearInProgress: boolean;
	scheduleRenumber(editor: unknown, info: unknown): void;
	runImmediateRenumber(editor: unknown, ctx: unknown): void;
	runClearNumbering(editor: unknown, ctx: unknown): void;
	batchRenumberRule(rule: PathRule): Promise<void>;
	strippableAffixes(): { prefixes: string[]; suffixes: string[] };
	renumberActiveFile(): void;
	renumberOnOpen(file: { path: string }): void;
	clearAllVaultNumbering(turnOffAutoNumber?: boolean): Promise<void>;
	freezeVaultNumbering(): Promise<void>;
	resumeFromRetired(): Promise<void>;
	onunload(): void;
	/** M13：标题索引（public 字段，HeadingLinkSuggest 也读它）。 */
	headingIndex: HeadingIndex;
	/** M13：标题索引增量更新的按文件去抖计时器。 */
	headingIndexTimers: Map<string, number>;
	scheduleHeadingIndexUpdate(editor: unknown, info: unknown): void;
	buildInitialHeadingIndex(): Promise<void>;
	setHeadingLinkSuggestEnabled(enabled: boolean): Promise<void>;
	/** VC 候选里本插件词典的词要不要去掉（Q46 / Q55）。 */
	shouldDropVcWord(word: unknown, ctx: unknown): boolean;
	/** 「这篇不编号」：写 false + 剥本插件编号（S30）。 */
	pauseNoteAndStripNumbering(path: string): Promise<boolean>;
	/** M13（1.0.28）：启动后的 VC 词典同步（重写词典 + reload 重试）。 */
	syncVcDictionaryAfterStartup(): Promise<void>;
	/** R 组（spec.md §A.11）：注册「复制编号大纲」「复制当前小节链接」两条命令。 */
	registerCopyCommands(): void;
	/** 继承自 Plugin 替身：全部经 `addCommand` 注册过的命令（见 obsidian-mock.ts）。 */
	commands: MockCommand[];
}

/** 以 H2 中文样式覆盖默认模板（用于「改模板后即时重排」）。 */
function cjkTemplate(): Template {
	return {
		...DEFAULT_TEMPLATE,
		levels: {
			...DEFAULT_TEMPLATE.levels,
			h2: { ...DEFAULT_TEMPLATE.levels.h2, numeral: "cjk" },
		},
	};
}

/** 以 H2 带圈样式覆盖默认模板（用于「改样式后已编号刷新」回归）。 */
function circledTemplate(): Template {
	return {
		...DEFAULT_TEMPLATE,
		levels: {
			...DEFAULT_TEMPLATE.levels,
			h2: { ...DEFAULT_TEMPLATE.levels.h2, numeral: "circled" },
		},
	};
}

/** 以 H2 前缀「第」覆盖默认模板（用于「全模板前后缀并集」接线）。 */
function prefixTemplate(): Template {
	return {
		...DEFAULT_TEMPLATE,
		name: "带前缀",
		levels: {
			...DEFAULT_TEMPLATE.levels,
			h2: { ...DEFAULT_TEMPLATE.levels.h2, prefix: "第" },
		},
	};
}

const defaultRules: PathRule[] = [{ pattern: "/", template: "默认" }];

function makePlugin(
	opts: {
		autoNumber?: boolean;
		delay?: number;
		allTemplates?: Template[];
		pathRules?: PathRule[];
		updateBacklinks?: boolean;
		/** 假「其它文件」库：path → 内容，供 Backlink 同步反查 / 写回。 */
		vaultFiles?: Record<string, string>;
		/**
		 * 真实 `getBacklinksForFile` 在「本文件自身含指向自己标题的 `[[#锚点]]` 链接」时，反查结果
		 * 也会把本文件自己列为一个 sourcePath（见 spec.md §3.12「同文件内链」）。默认 mock 会排除
		 * 目标自身（历史上只测「别的文件」），置 true 时改为**包含**目标自身，用于回归自链接场景。
		 */
		selfBacklink?: boolean;
		/** 收窄 `getBacklinksForFile` 列出的引用方（模拟它漏报只在属性里引用的文件，testplan M32）。 */
		backlinkSources?: string[];
		/** 去掉半公开的 `getBacklinksForFile`（模拟该 API 缺失，testplan M32）。 */
		noBacklinkApi?: boolean;
		/** 公开 API `metadataCache.resolvedLinks` 的替身：sourcePath → { destPath: 次数 }。 */
		resolvedLinks?: Record<string, Record<string, number>>;
	} = {},
) {
	const tplBox = { current: DEFAULT_TEMPLATE };
	let activeView: { editor: FakeEditor; file?: { path: string } } | null = null;
	// renumberActiveFile 现遍历 getLeavesOfType("markdown")（修设置面板打开时活动视图为 null 的 bug）。
	let leaves: Array<{ view: { editor: FakeEditor; file?: { path: string } } }> = [];
	/**
	 * 「当前活动文件」的显式覆盖：用于模拟**活动文件与被检查文件不一致**的真实场景——防抖计时器
	 * 在用户已经切走之后才到期、批量刷新遍历后台叶子。不设时回落到活动视图的文件（J13/J14）。
	 */
	let activeFileOverride: { path: string } | null = null;
	const templates = () => opts.allTemplates ?? [tplBox.current];
	// 假 vault：getAbstractFileByPath 返回 mock TFile 实例（main.ts 用 instanceof TFile 收窄，
	// 对象字面量会被判为「非文件」跳过），process 读改写回内存。
	const vaultFiles = new Map<string, string>(Object.entries(opts.vaultFiles ?? {}));
	// M13：假 adapter（vault.adapter）承载插件目录下的文件（VC 词典等），write 计数供去重断言。
	const adapterFiles = new Map<string, string>();
	const adapterWrite = vi.fn(async (p: string, c: string) => {
		adapterFiles.set(p, c);
	});
	const fileBasename = (p: string) => (p.split("/").pop() ?? p).replace(/\.md$/i, "");
	const makeTFile = (p: string) =>
		Object.assign(new MockTFile(), { path: p, basename: fileBasename(p) });
	const vault = {
		getAbstractFileByPath: (p: string) => (vaultFiles.has(p) ? makeTFile(p) : null),
		process: async (file: { path: string }, fn: (c: string) => string) => {
			const next = fn(vaultFiles.get(file.path) ?? "");
			vaultFiles.set(file.path, next);
			return next;
		},
		// 清除全库编号（敏感操作 TAB）用到的三个最小接口。
		getMarkdownFiles: () =>
			[...vaultFiles.keys()].map((p) => ({ path: p, basename: fileBasename(p) })),
		read: async (file: { path: string }) => vaultFiles.get(file.path) ?? "",
		configDir: ".obsidian",
		adapter: {
			exists: async (p: string) => adapterFiles.has(p),
			read: async (p: string) => adapterFiles.get(p) ?? "",
			write: adapterWrite,
		},
		/**
		 * 「这个文件自己的内容」——`renumberOnOpen` 的判断依据（J15）。**刻意不走编辑器**：真实
		 * Obsidian 在 `file-open` 那一刻编辑器还显示着上一篇，读编辑器会拿到别的文件的内容。
		 * 显式给了 `vaultFiles` 就用它（可与编辑器内容不一致，正是要建模的那个瞬间）；
		 * 没给则回落到持有该文件的视图，保持既有用例（内容只活在 FakeEditor 里）行为不变。
		 */
		cachedRead: async (file: { path: string }) => {
			if (vaultFiles.has(file.path)) {
				return vaultFiles.get(file.path) ?? "";
			}
			const leaf = leaves.find((l) => l.view.file?.path === file.path);
			if (leaf) {
				return leaf.view.editor.getValue();
			}
			if (activeView?.file?.path === file.path) {
				return activeView.editor.getValue();
			}
			return "";
		},
		modify: async (file: { path: string }, content: string) => {
			vaultFiles.set(file.path, content);
		},
	};
	// 假 metadataCache：getBacklinksForFile 返回 { data: Map(sourcePath → []) }，默认列出除目标外的
	// 全部假文件（rewrite 对不含匹配链接者自然 no-op）；resolvedLinks 默认缺省（M32 用例显式给）。
	const metadataCache: {
		getBacklinksForFile?: (target: { path: string }) => unknown;
		resolvedLinks?: Record<string, Record<string, number>>;
		fileToLinktext?: (
			file: { path: string },
			sourcePath: string,
			omitMdExtension?: boolean,
		) => string;
	} = {
		resolvedLinks: opts.resolvedLinks,
		// 照 Obsidian 的规则：文件名在库里唯一时写文件名，重名时写（不带 .md 的）路径（Q47）。
		fileToLinktext: (file) => {
			const base = (p: string) => p.split("/").pop()!.replace(/.md$/, "");
			const dup =
				[...vaultFiles.keys()].filter((p) => base(p) === base(file.path)).length > 1;
			return dup ? file.path.replace(/.md$/, "") : base(file.path);
		},
	};
	if (!opts.noBacklinkApi) {
		metadataCache.getBacklinksForFile = (target: { path: string }) => {
			const sources =
				opts.backlinkSources ?? [...vaultFiles.keys()].filter((p) => p !== target.path);
			if (opts.selfBacklink) {
				sources.push(target.path);
			}
			return { data: new Map(sources.map((p) => [p, []])) };
		};
	}
	// R 组「复制当前小节链接」：真实 Obsidian 按用户的链接设置拼装内部链接，这里只记录调用参数，
	// 返回值本身不参与断言（命令层只关心「传给它的 file/subpath/alias 对不对」，见 main.test.ts）。
	const generateMarkdownLink = vi.fn(
		(file: { path: string }, _sourcePath: string, subpath?: string, alias?: string) =>
			`[[${file.path}${subpath ?? ""}${alias ? "|" + alias : ""}]]`,
	);
	const app = {
		workspace: {
			getActiveViewOfType: (
				_cls: unknown,
			): { editor: FakeEditor; file?: { path: string } } | null => activeView,
			getLeavesOfType: (_type: string) => leaves,
			// 「用户当前正看着哪个文件」——迁移守卫据此决定要不要弹提示（J13：只为活动文件发声）。
			// 由 setActiveView / setActiveFile 驱动；两者都没设过时返回 null（= 无活动文件）。
			getActiveFile: (): { path: string } | null =>
				activeFileOverride ?? activeView?.file ?? null,
		},
		vault,
		metadataCache,
		fileManager: { generateMarkdownLink },
	};
	const PluginCtor = AutoHeadingsPlugin as unknown as new (
		app: unknown,
		manifest: unknown,
	) => AutoHeadingsPlugin;
	const plugin = new PluginCtor(app, { id: "auto-headings", dir: "plugins/auto-headings" });
	const p = plugin as unknown as PluginInternals;
	p.settings = {
		autoNumber: opts.autoNumber ?? true,
		debounceDelay: opts.delay ?? 300,
		pathRules: opts.pathRules ?? [...defaultRules],
		// 锁定中文，使 Notice 断言（本测试用中文文案）稳定，不受运行环境 Obsidian 语言探测影响。
		language: "zh",
		updateBacklinks: opts.updateBacklinks ?? false,
		headingLinkSuggestEnabled: true,
		vcIntegrationMode: "off",
	};
	p.templateStore = {
		getDefault: () => tplBox.current,
		all: () => templates(),
		// 「默认」恒映射到当前活动模板；其它名按 allTemplates 查找。
		get: (name: string) =>
			name === "默认" ? tplBox.current : templates().find((t) => t.name === name),
		has: (name: string) => name === "默认" || templates().some((t) => t.name === name),
	};
	return {
		p,
		vaultFiles,
		adapterFiles,
		adapterWrite,
		generateMarkdownLink,
		setTemplate: (t: Template) => {
			tplBox.current = t;
		},
		setActiveView: (v: { editor: FakeEditor; file?: { path: string } } | null) => {
			activeView = v;
			// 设置面板的「改模板即时重排」走 getLeavesOfType；单文件场景下叶子即活动视图。
			leaves = v ? [{ view: v }] : [];
		},
		/** 显式指定「用户当前正看着哪个文件」，与被检查的文件解耦（J13：跨文件误弹的回归）。 */
		setActiveFile: (f: { path: string } | null) => {
			activeFileOverride = f;
		},
		setLeaves: (vs: Array<{ editor: FakeEditor; file?: { path: string } }>) => {
			leaves = vs.map((view) => ({ view }));
		},
	};
}

/** 排空微任务队列（Backlink 同步是 fire-and-forget 的异步 vault.process，需 flush 后断言）。 */
async function flushPromises(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

const fileInfo = (path: string) => ({ file: { path } });

beforeEach(() => {
	(globalThis as unknown as { window: unknown }).window = globalThis;
	vi.useFakeTimers();
	Notice.messages.length = 0;
	Notice.lastFragment = null;
	Notice.instances.length = 0;
	Modal.instances.length = 0;
});

afterEach(() => {
	vi.useRealTimers();
});

describe("scheduleRenumber：写回、单一事务、幂等与 frontmatter / 双层开关门控", () => {
	it("自动触发对未编号内容写回正确编号，且只发起一次事务（J4）", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor(["# 文档", "## 章", "### 节", "## 章二"].join("\n"));
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.getValue()).toBe(
			[
				`# 文档`,
				`## ${WORD_JOINER}1 ${WORD_JOINER}章`,
				`### ${WORD_JOINER}1.1 ${WORD_JOINER}节`,
				`## ${WORD_JOINER}2 ${WORD_JOINER}章二`,
			].join("\n"),
		);
		// 多行改动合并为一次事务（一次撤销即可回退整次重排）。
		expect(ed.txnCount).toBe(1);
	});

	it("内容已是正确编号时不改动、不发起事务（幂等）", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}章`);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(0);
	});

	it("frontmatter 显式 false：自动触发跳过、不改动（I2）", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor(
			["---", "obsidian-auto-headings: false", "---", "## 章"].join("\n"),
		);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.getValue()).toContain("## 章");
		expect(ed.getValue()).not.toContain("## 1 章");
		expect(ed.txnCount).toBe(0);
	});

	it("frontmatter 非 OFF（缺省）：照常编号（I1）", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor(["---", "title: 笔记", "---", "## 章"].join("\n"));
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.getValue()).toContain(`## ${WORD_JOINER}1 ${WORD_JOINER}章`);
	});

	it("J8：IME 组合中防抖到点不写回、顺延一个周期，compositionend 后正常写回", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor("## 章");
		p.imeComposing = true; // 模拟 compositionstart（拼音组合中）。
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(0); // 组合中：不写回，仅顺延。
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(0); // 仍在组合：继续顺延。
		p.imeComposing = false; // 模拟 compositionend（上屏）。
		vi.advanceTimersByTime(300);
		expect(ed.getValue()).toContain(`## ${WORD_JOINER}1 ${WORD_JOINER}章`); // 顺延的周期正常写回。
	});
});

describe("scheduleRenumber：防抖合并 / 多文件独立 / 卸载取消 / 全局开关", () => {
	it("延迟内多次触发只在停顿后编号一次（J1）", () => {
		const { p } = makePlugin({ delay: 300 });
		const ed = new FakeEditor("## 章");
		const info = fileInfo("a.md");
		p.scheduleRenumber(ed, info);
		p.scheduleRenumber(ed, info);
		p.scheduleRenumber(ed, info);
		// 到期前不应有任何写回。
		expect(ed.getValue()).toBe("## 章");
		expect(ed.txnCount).toBe(0);
		vi.advanceTimersByTime(300);
		// 三次调度合并为一次编号。
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}章`);
		expect(ed.txnCount).toBe(1);
	});

	it("防抖以文件路径为单位，互不取消（J3）", () => {
		const { p } = makePlugin({ delay: 300 });
		const edA = new FakeEditor("## 甲");
		const edB = new FakeEditor("## 乙");
		p.scheduleRenumber(edA, fileInfo("a.md"));
		p.scheduleRenumber(edB, fileInfo("b.md"));
		vi.advanceTimersByTime(300);
		expect(edA.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}甲`);
		expect(edB.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}乙`);
	});

	it("卸载插件取消所有待处理更新，不再写回（J2）", () => {
		const { p } = makePlugin({ delay: 300 });
		const ed = new FakeEditor("## 章");
		p.scheduleRenumber(ed, fileInfo("a.md"));
		p.onunload(); // 模拟关闭/卸载：清掉待处理计时器
		vi.advanceTimersByTime(300);
		expect(ed.getValue()).toBe("## 章");
		expect(ed.txnCount).toBe(0);
	});

	it("全局自动编号关 + 无 frontmatter：不安排任何更新（I4）", () => {
		const { p } = makePlugin({ autoNumber: false });
		const ed = new FakeEditor("## 章");
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(0);
	});

	it("调度后、到期前关闭全局开关：到期回调再校验后跳过", () => {
		const { p } = makePlugin({ delay: 300 });
		const ed = new FakeEditor("## 章");
		p.scheduleRenumber(ed, fileInfo("a.md"));
		p.settings.autoNumber = false; // 其间用户关掉了开关
		vi.advanceTimersByTime(300);
		expect(ed.getValue()).toBe("## 章");
		expect(ed.txnCount).toBe(0);
	});

	it("全局自动编号关 + frontmatter true：仍自动触发（I3，文件级强制 opt-in）", () => {
		const { p } = makePlugin({ autoNumber: false });
		const ed = new FakeEditor(
			["---", "obsidian-auto-headings: true", "---", "## 章"].join("\n"),
		);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.getValue()).toContain(`## ${WORD_JOINER}1 ${WORD_JOINER}章`);
		expect(ed.txnCount).toBe(1);
	});

	it("无任何路径规则命中：自动触发静默跳过、不弹提示（I7 自动）", () => {
		const { p } = makePlugin({ pathRules: [] });
		const ed = new FakeEditor("## 章");
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.getValue()).toBe("## 章");
		expect(ed.txnCount).toBe(0);
		expect(Notice.messages).toHaveLength(0);
	});
});

describe("runImmediateRenumber：手动路径绕过开关与 OFF、仅受模板命中约束", () => {
	it("立即编号并取消同文件待处理的防抖（不二次触发，J7）", () => {
		const { p } = makePlugin({ delay: 300 });
		const ed = new FakeEditor("## 章");
		const ctx = fileInfo("a.md");
		p.scheduleRenumber(ed, ctx); // 先排一个待处理更新
		p.runImmediateRenumber(ed, ctx);
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}章`);
		expect(ed.txnCount).toBe(1);
		expect(Notice.messages).toContain("已重新编号");
		// 待处理的防抖应被取消：推进时间不再产生第二次事务。
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(1);
	});

	it("内容无需改动时提示「无需改动」、不发起事务", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}章`);
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		expect(ed.txnCount).toBe(0);
		expect(Notice.messages).toContain("无需改动");
	});

	it("全局自动编号关 + frontmatter false：手动命令照常编号（I6，绕过开关与 false）", () => {
		const { p } = makePlugin({ autoNumber: false });
		const ed = new FakeEditor(
			["---", "obsidian-auto-headings: false", "---", "## 章"].join("\n"),
		);
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		// 1.0.15：本命令顺带移除 fm:false（H15 闭环）——该键是唯一一项，整个块一并移除。
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}章`);
		expect(ed.txnCount).toBe(1);
		expect(Notice.messages).toContain("已重新编号，并恢复本文件的自动编号");
	});

	it("无任何路径规则命中：手动命令弹 Notice、不改动（I7 手动）", () => {
		const { p } = makePlugin({ pathRules: [] });
		const ed = new FakeEditor("## 章");
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		expect(ed.getValue()).toBe("## 章");
		expect(ed.txnCount).toBe(0);
		expect(Notice.messages).toContain("当前文件未匹配任何路径规则，无法编号");
	});
});

describe("getTemplateForFile：按路径规则解析模板", () => {
	it("/ 根规则匹配任意文件 → 默认模板", () => {
		const { p } = makePlugin();
		expect(p.getTemplateForFile("anywhere/note.md")?.name).toBe(DEFAULT_TEMPLATE.name);
	});

	it("无规则匹配（空规则表）→ null", () => {
		const { p } = makePlugin({ pathRules: [] });
		expect(p.getTemplateForFile("a.md")).toBeNull();
	});

	it("更具体的文件夹规则优先于 / 根规则", () => {
		const tpl: Template = { ...DEFAULT_TEMPLATE, name: "技术文档" };
		const { p } = makePlugin({
			allTemplates: [DEFAULT_TEMPLATE, tpl],
			pathRules: [
				{ pattern: "/", template: "默认" },
				{ pattern: "Projects/", template: "技术文档" },
			],
		});
		expect(p.getTemplateForFile("Projects/a.md")?.name).toBe("技术文档");
		expect(p.getTemplateForFile("Other/a.md")?.name).toBe("默认");
	});
});

describe("renumberActiveFile：设置面板改模板后即时重排（J5）", () => {
	it("改模板后对当前活动文件即时重排（默认 → 中文）", () => {
		const { p, setTemplate, setActiveView } = makePlugin();
		const ed = new FakeEditor("## 章");
		setActiveView({ editor: ed, file: { path: "active.md" } });
		p.renumberActiveFile();
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}章`);
		// 模板改成中文样式后再调用：WJ 快速路径精确剥净旧前缀，写入新前缀（不叠加）。
		setTemplate(cjkTemplate());
		p.renumberActiveFile();
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}一 ${WORD_JOINER}章`);
	});

	it("全局自动编号关：renumberActiveFile 静默跳过", () => {
		const { p, setActiveView } = makePlugin({ autoNumber: false });
		const ed = new FakeEditor("## 章");
		setActiveView({ editor: ed, file: { path: "active.md" } });
		p.renumberActiveFile();
		expect(ed.getValue()).toBe("## 章");
	});

	it("无活动 Markdown 视图：不抛错、不动作", () => {
		const { p, setActiveView } = makePlugin();
		setActiveView(null);
		expect(() => p.renumberActiveFile()).not.toThrow();
	});

	it("改模板样式后已编号标题即时刷新（一 → ①，实测 bug 回归）", () => {
		const { p, setTemplate, setLeaves } = makePlugin();
		setTemplate(cjkTemplate());
		const ed = new FakeEditor("## 章");
		setLeaves([{ editor: ed, file: { path: "a.md" } }]);
		p.renumberActiveFile();
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}一 ${WORD_JOINER}章`);
		// 改样式 cjk → circled，已有的「一」编号应被刷新成「①」（此前因活动视图为 null 而不更新）。
		setTemplate(circledTemplate());
		p.renumberActiveFile();
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}① ${WORD_JOINER}章`);
	});

	it("遍历全部打开叶子：多个文件同时重排（不依赖哪个是活动视图）", () => {
		const { p, setLeaves } = makePlugin();
		const edA = new FakeEditor("## 甲");
		const edB = new FakeEditor("## 乙");
		setLeaves([
			{ editor: edA, file: { path: "a.md" } },
			{ editor: edB, file: { path: "b.md" } },
		]);
		p.renumberActiveFile();
		expect(edA.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}甲`);
		expect(edB.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}乙`);
	});
});

describe("renumberOnOpen：打开文件即按当前生效模板自动重排（J9，用户需求）", () => {
	it("路径规则改投新模板后，尚未编辑、只是打开该文件即按新模板重排", async () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor("## 章");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}章`);
	});

	it("已是当前模板的正确格式：打开时静默 no-op，不重复写回", async () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}章`);
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		expect(ed.txnCount).toBe(0);
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}章`);
	});

	it("全局自动编号关 + 无 frontmatter：打开不触发（同 I4 门控）", async () => {
		const { p, setActiveView } = makePlugin({ autoNumber: false });
		const ed = new FakeEditor("## 章");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		expect(ed.getValue()).toBe("## 章");
	});

	it("frontmatter 显式 false：即便全局开也不触发（同 I2 门控）", async () => {
		const { p, setActiveView } = makePlugin();
		const content = ["---", "obsidian-auto-headings: false", "---", "## 章"].join("\n");
		const ed = new FakeEditor(content);
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		expect(ed.getValue()).toBe(content);
	});

	it("无任何路径规则命中：静默跳过、不抛错", async () => {
		const { p, setActiveView } = makePlugin({ pathRules: [] });
		const ed = new FakeEditor("## 章");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		expect(() => p.renumberOnOpen({ path: "a.md" })).not.toThrow();
		await flushPromises();
		expect(ed.getValue()).toBe("## 章");
	});

	it("打开的文件与当前活动视图不一致（如后台/快速切换）：不处理该文件", async () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor("## 章");
		setActiveView({ editor: ed, file: { path: "active.md" } });
		p.renumberOnOpen({ path: "other.md" });
		await flushPromises();
		expect(ed.getValue()).toBe("## 章");
	});

	it("无活动 Markdown 视图：不抛错、不动作", async () => {
		const { p, setActiveView } = makePlugin();
		setActiveView(null);
		expect(() => p.renumberOnOpen({ path: "a.md" })).not.toThrow();
		await flushPromises();
	});
});

describe("迁移守卫：疑似外来编号且插件从未接触过的文件，自动路径跳过写入（J10）", () => {
	it("scheduleRenumber 命中守卫：不写回、Notice 提示一次，重复触发不再重复提示", () => {
		const { p, setActiveFile } = makePlugin();
		const ed = new FakeEditor("## 1 红米\n### 1.1 工艺");
		setActiveFile({ path: "a.md" }); // 用户正看着这个文件（提示只为活动文件发声，J13）。
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.getValue()).toBe("## 1 红米\n### 1.1 工艺");
		expect(ed.txnCount).toBe(0);
		expect(Notice.messages).toHaveLength(1);
		// 用户继续编辑，仍是同样的疑似外来编号内容：静默跳过、不再重复提示。
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(0);
		expect(Notice.messages).toHaveLength(1);
	});

	it("renumberOnOpen 命中守卫：打开疑似迁移文件不写回，仅提示", async () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor("## 第3章 引言");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		expect(ed.getValue()).toBe("## 第3章 引言");
		expect(ed.txnCount).toBe(0);
		expect(Notice.messages).toHaveLength(1);
	});

	it("renumberActiveFile 命中守卫：只跳过疑似迁移的文件，其余正常编号", () => {
		const { p, setLeaves } = makePlugin();
		const edForeign = new FakeEditor("## 1 红米");
		const edNormal = new FakeEditor("## 概述");
		setLeaves([
			{ editor: edForeign, file: { path: "old.md" } },
			{ editor: edNormal, file: { path: "new.md" } },
		]);
		p.renumberActiveFile();
		expect(edForeign.getValue()).toBe("## 1 红米");
		expect(edNormal.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}概述`);
	});

	it("已含插件自己 WJ 编号的文件：守卫只在「插件从未接触过」时生效，故不拦截——新段落仍会按方案A叠加（已知边界，非本次修复范围）", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}已编号\n### 1.1 新段落`);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		// 守卫未拦截（全文已含 WJ），常规 stripPrefix 只认 WJ 边界：`1.1 新段落` 当正文、叠加编号。
		expect(ed.getValue()).toBe(
			`## ${WORD_JOINER}1 ${WORD_JOINER}已编号\n### ${WORD_JOINER}1.1 ${WORD_JOINER}1.1 新段落`,
		);
		expect(Notice.messages).toHaveLength(0);
	});

	it("手动命令「立即重新编号」绕过守卫，照常执行（与既有开关豁免原则一致）", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor("## 1 红米");
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}1 红米`);
	});

	it("典型迁移工作流：先手动「清理非本插件编号」，守卫随即解除，自动路径正常接管", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor("## 1 红米\n### 1.1 工艺");
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(0); // 守卫先拦下。

		(
			p as unknown as { runClearForeignNumbering(e: unknown, c: unknown): void }
		).runClearForeignNumbering(ed, fileInfo("a.md"));
		expect(ed.getValue()).toBe("## 红米\n### 工艺");

		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.getValue()).toBe(
			`## ${WORD_JOINER}1 ${WORD_JOINER}红米\n### ${WORD_JOINER}1.1 ${WORD_JOINER}工艺`,
		);
	});
});

describe("file-open 判断依据是文件自身内容而非编辑器缓冲区（J15，1.0.21 修第四轮真机反馈）", () => {
	/**
	 * 真机链路（用户第四轮给的干净复现）：a、b 是正常文件，C 含外来编号。
	 * `a → C` 不弹提示、`C → b` 反而弹且没什么可清理——**编辑器内容正好落后一个文件**：
	 * 打开 C 时编辑器还显示 a 的内容（干净 ⇒ 不弹），打开 b 时编辑器还显示 C 的内容
	 * （脏 ⇒ 弹，但提示挂在 b 上，点进去按 b 的真实内容算自然是「没什么可清理」）。
	 *
	 * 建模方式：`vaultFiles` 放**文件自己的真实内容**，`FakeEditor` 放**滞后一个文件的内容**。
	 * 只要实现读的是 `vault.cachedRead(file)` 而不是 `editor.getValue()`，两条断言就都成立。
	 */
	const clean = "## 普通标题";
	const foreign = "## 1 红米";

	it("a → C（编辑器还显示 a 的干净内容）：仍能认出 C 是脏的并**立即**提示", async () => {
		const { p, setActiveView, setActiveFile } = makePlugin({
			vaultFiles: { "C.md": foreign },
		});
		// 编辑器滞后：view.file 已是 C.md，内容却还是上一篇 a.md 的。
		const shared = new FakeEditor(clean);
		setActiveView({ editor: shared, file: { path: "C.md" } });
		setActiveFile({ path: "C.md" });

		p.renumberOnOpen({ path: "C.md" });
		await flushPromises();

		expect(Notice.messages).toHaveLength(1); // 打开 C 就该弹。
	});

	it("C → b（编辑器还显示 C 的脏内容）：**不**为干净的 b 弹提示", async () => {
		const { p, setActiveView, setActiveFile } = makePlugin({
			vaultFiles: { "b.md": clean },
		});
		// 编辑器滞后：view.file 已是 b.md，内容却还是上一篇 C.md 的（脏）。
		const shared = new FakeEditor(foreign);
		setActiveView({ editor: shared, file: { path: "b.md" } });
		setActiveFile({ path: "b.md" });

		p.renumberOnOpen({ path: "b.md" });
		await flushPromises();

		expect(Notice.messages).toHaveLength(0); // b 是干净的，不该弹。
	});

	it("编辑器尚未换到位时**只判断不写入**（宁可这轮不重排，也不能把别的文件的编号写进来）", async () => {
		const { p, setActiveView, setActiveFile } = makePlugin({
			vaultFiles: { "b.md": clean },
		});
		const shared = new FakeEditor(foreign); // 仍持上一篇的内容。
		setActiveView({ editor: shared, file: { path: "b.md" } });
		setActiveFile({ path: "b.md" });

		p.renumberOnOpen({ path: "b.md" });
		await flushPromises();

		expect(shared.getValue()).toBe(foreign); // 一个字都没动。
		expect(shared.txnCount).toBe(0);
	});

	it("编辑器已换到位（内容与文件一致）：照常按模板重排（J9 语义不受影响）", async () => {
		const { p, setActiveView, setActiveFile } = makePlugin({
			vaultFiles: { "b.md": clean },
		});
		const ed = new FakeEditor(clean); // 与文件内容一致 = 已换到位。
		setActiveView({ editor: ed, file: { path: "b.md" } });
		setActiveFile({ path: "b.md" });

		p.renumberOnOpen({ path: "b.md" });
		await flushPromises();

		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}普通标题`);
	});

	it("延后之后用户又切走了：整轮作废，不动任何文件", async () => {
		const { p, setActiveView, setActiveFile } = makePlugin();
		const ed = new FakeEditor("## 章");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		setActiveFile({ path: "a.md" });

		p.renumberOnOpen({ path: "a.md" });
		setActiveFile({ path: "b.md" }); // 这一瞬用户又切走了。
		await flushPromises();

		expect(ed.getValue()).toBe("## 章"); // 没有按 a.md 的模板动 b.md 的编辑器。
		expect(ed.txnCount).toBe(0);
	});

	it("防抖到期时该叶子已切到别的文件：本轮作废（不为看不见的文件弹提示、更不写错文件）", () => {
		const { p, setActiveFile } = makePlugin();
		const ed = new FakeEditor("## 1 红米");
		// info.file 与 editor 都是「同一个叶子」的引用；切换文件后 info.file.path 会变。
		const info = { file: { path: "a.md" } };
		setActiveFile({ path: "a.md" });

		p.scheduleRenumber(ed, info);
		info.file.path = "b.md"; // 叶子在防抖窗口内切到了 b.md。
		setActiveFile({ path: "b.md" });
		vi.advanceTimersByTime(300);

		expect(Notice.messages).toHaveLength(0);
		expect(ed.txnCount).toBe(0);
	});
});

describe("迁移守卫提示只为当前活动文件发声（J13，1.0.19 修真机跨文件误弹）", () => {
	it("**真机复现**：防抖计时器在用户切走之后才到期 → 不为已经看不见的文件弹提示", () => {
		// 用户报告的链路：在 a.md（外来编号）里敲了字 → 300ms 还没到就切到 b.md →
		// 计时器在切换之后才到期。旧实现此时会弹出一条「说的是 a.md」的提示，而用户眼前是
		// b.md，于是读成「b.md 有问题」，点进去又发现没什么可清理。
		const { p, setActiveFile } = makePlugin();
		const a = new FakeEditor("## 1 红米");

		setActiveFile({ path: "a.md" });
		p.scheduleRenumber(a, fileInfo("a.md")); // 在 a.md 里打字，安排计时器。
		setActiveFile({ path: "b.md" }); // 计时器到期前切走。
		vi.advanceTimersByTime(300);

		expect(Notice.messages).toHaveLength(0); // 不为看不见的 a.md 弹提示。
	});

	it("批量刷新遍历全部叶子时，只有当前活动的那个疑似文件会弹提示", () => {
		// renumberActiveFile（改模板后即时重排）遍历所有打开的叶子，后台文件同样会过守卫检查——
		// 若不加活动文件校验，改一次模板就会为每个后台脏文件各弹一条。
		const { p, setLeaves, setActiveFile } = makePlugin();
		const front = new FakeEditor("## 1 红米");
		const back = new FakeEditor("## 2 工艺");
		setLeaves([
			{ editor: front, file: { path: "front.md" } },
			{ editor: back, file: { path: "back.md" } },
		]);
		setActiveFile({ path: "front.md" });

		p.renumberActiveFile();

		expect(Notice.messages).toHaveLength(1); // 只有 front.md 那条。
	});

	it("同一文件内连续打字：屏幕上始终只有一条提示，不堆叠也不闪烁", () => {
		const { p, setActiveFile } = makePlugin();
		const a = new FakeEditor("## 1 红米");
		setActiveFile({ path: "a.md" });

		for (let i = 0; i < 3; i++) {
			p.scheduleRenumber(a, fileInfo("a.md"));
			vi.advanceTimersByTime(300);
		}

		expect(Notice.messages).toHaveLength(1); // 已有一条就不重建。
		expect(Notice.instances.filter((n) => !n.hidden)).toHaveLength(1);
	});

	it("切到别的文件：上一条提示被收起（不留下指向另一篇笔记的孤儿提示）", async () => {
		const { p, setActiveView, setActiveFile } = makePlugin();
		const a = new FakeEditor("## 1 红米");
		const b = new FakeEditor("## 普通标题");

		setActiveView({ editor: a, file: { path: "a.md" } });
		setActiveFile({ path: "a.md" });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		expect(Notice.messages).toHaveLength(1);
		expect(Notice.instances[0].hidden).toBe(false);

		// 切到 b.md：file-open 触发，a.md 那条提示应当被收起。
		setActiveView({ editor: b, file: { path: "b.md" } });
		setActiveFile({ path: "b.md" });
		p.renumberOnOpen({ path: "b.md" });
		await flushPromises();
		expect(Notice.instances[0].hidden).toBe(true);
	});

	it("切走再切回仍命中守卫：重新提示（这是 1.0.17 反馈要修的原始诉求）", async () => {
		const { p, setActiveView, setActiveFile } = makePlugin();
		const a = new FakeEditor("## 1 红米");
		const b = new FakeEditor("## 普通标题");

		setActiveView({ editor: a, file: { path: "a.md" } });
		setActiveFile({ path: "a.md" });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		expect(Notice.messages).toHaveLength(1);

		setActiveView({ editor: b, file: { path: "b.md" } });
		setActiveFile({ path: "b.md" });
		p.renumberOnOpen({ path: "b.md" });
		await flushPromises();

		setActiveView({ editor: a, file: { path: "a.md" } });
		setActiveFile({ path: "a.md" });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		expect(Notice.messages).toHaveLength(2); // 回来后重新提示。
	});

	it("文件被清理干净后：那条提示主动收起（告警已不成立）", () => {
		const { p, setActiveFile } = makePlugin();
		const a = new FakeEditor("## 1 红米");
		setActiveFile({ path: "a.md" });

		p.scheduleRenumber(a, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(Notice.instances[0].hidden).toBe(false);

		a.setValue("## 红米"); // 用户自己清理干净。
		p.scheduleRenumber(a, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(Notice.instances[0].hidden).toBe(true);
	});

	it("重新打开后若已清理干净，不再命中守卫、也不再提示", async () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor("## 1 红米");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		expect(Notice.messages).toHaveLength(1);

		ed.setValue("## 红米"); // 用户手动清理干净。
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		expect(Notice.messages).toHaveLength(1); // 未再命中守卫，无新提示。
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}红米`); // 正常接管编号。
	});
});

describe("迁移守卫 Notice 可点击 → 清理预览确认框（J14/J17）", () => {
	it("点击链接：打开确认框，预览已套用模板（非仅剥离中间态）；全部勾选时确认后一步到位、不必等下一次防抖", async () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor("## 1 红米\n### 1.1 工艺");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		expect(Notice.messages).toHaveLength(1);

		const frag = Notice.lastFragment;
		expect(frag).not.toBeNull();
		expect(frag!.children).toHaveLength(1); // 唯一的可点击链接。
		const link = frag!.children[0];
		expect(link.tagName).toBe("a");

		link.click();

		// 原 Notice 收起。
		expect(Notice.instances[0]?.hidden).toBe(true);
		// 打开了恰好一个确认框，候选与 previewForeignNumberingCleanup 的计算结果一致。
		expect(Modal.instances).toHaveLength(1);
		const modal = Modal.instances[0] as unknown as {
			candidates: { lineIndex: number; before: string }[];
			computePreview: (
				keepLines: ReadonlySet<number>,
			) => { lineIndex: number; before: string; after: string }[];
			onConfirm: (keepLines: ReadonlySet<number>) => void;
		};
		expect(modal.candidates).toEqual([
			{ lineIndex: 0, before: "## 1 红米" },
			{ lineIndex: 1, before: "### 1.1 工艺" },
		]);

		// 默认全部勾选（keepLines 为空集）时的预览：已套模板，不是仅剥离外来编号的中间态。
		expect(modal.computePreview(new Set())).toEqual([
			{
				lineIndex: 0,
				before: "## 1 红米",
				after: `## ${WORD_JOINER}1 ${WORD_JOINER}红米`,
				tier: "sure",
			},
			{
				lineIndex: 1,
				before: "### 1.1 工艺",
				after: `### ${WORD_JOINER}1.1 ${WORD_JOINER}工艺`,
				tier: "sure",
			},
		]);

		// 确认清理（全部勾选）：一步到位立即套模板，与手动「清理非本插件的标题编号」+ 等一轮防抖的
		// 最终效果一致，但不必等待（J17）。
		modal.onConfirm(new Set());
		expect(ed.getValue()).toBe(
			`## ${WORD_JOINER}1 ${WORD_JOINER}红米\n### ${WORD_JOINER}1.1 ${WORD_JOINER}工艺`,
		);
	});

	it("取消勾选某条：保留原文，模板编号仍照常叠加在前面，且此后不再触发迁移守卫（J17）", async () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor("## 1 红米\n### 1.1 工艺");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		Notice.lastFragment!.children[0].click();

		const modal = Modal.instances[0] as unknown as {
			computePreview: (
				keepLines: ReadonlySet<number>,
			) => { lineIndex: number; before: string; after: string }[];
			onConfirm: (keepLines: ReadonlySet<number>) => void;
		};

		// 取消勾选第 0 行（保留「1 红米」原文，不剥离）。
		const preview = modal.computePreview(new Set([0]));
		expect(preview[0].after).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}1 红米`); // 模板前缀 + 原文，双重编号观感（既有语义）。
		expect(preview[1].after).toBe(`### ${WORD_JOINER}1.1 ${WORD_JOINER}工艺`); // 勾选的仍正常剥离 + 套模板。

		modal.onConfirm(new Set([0]));
		expect(ed.getValue()).toBe(
			`## ${WORD_JOINER}1 ${WORD_JOINER}1 红米\n### ${WORD_JOINER}1.1 ${WORD_JOINER}工艺`,
		);

		// 写入后全文已含 WJ，迁移守卫此后不会再对本文件命中——不存在「保留的那条下一轮又被拦」的问题。
		Notice.messages.length = 0;
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(Notice.messages).toHaveLength(0);
	});

	it("不确认（相当于点「取消」/直接关闭）不改动文件内容", async () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor("## 1 红米");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		Notice.lastFragment!.children[0].click();
		expect(Modal.instances).toHaveLength(1);
		// 不调用 onConfirm：内容原封不动。
		expect(ed.getValue()).toBe("## 1 红米");
	});

	it("J33：存疑条目初始不勾；会套模板时选项标明，供「不清理，直接编号」按钮", async () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor("## 1 红米\n## 2024 总结");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		expect(Notice.messages[0]).toContain("1"); // 处数只数确定（J24 / J33）。
		Notice.lastFragment!.children[0].click();
		const modal = Modal.instances[0] as unknown as {
			keepLines: Set<number>;
			options: { renumbers?: boolean };
			onConfirm: (keepLines: ReadonlySet<number>) => void;
		};
		expect([...modal.keepLines]).toEqual([1]);
		expect(modal.options.renumbers).toBe(true);
		// 一条都不勾地确认 = 不清理，直接编号：原文保留，插件写入编号接管。
		modal.onConfirm(new Set([0, 1]));
		expect(ed.getValue()).toBe(
			`## ${WORD_JOINER}1 ${WORD_JOINER}1 红米\n## ${WORD_JOINER}2 ${WORD_JOINER}2024 总结`,
		);
	});

	it("J34：清理命令只剥确定，存疑跳过并在提示里给「检查…」，点开即清理预览框", () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor("## 1 概述\n## 2024 总结");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		(
			p as unknown as { runClearForeignNumbering(e: unknown, c: unknown): void }
		).runClearForeignNumbering(ed, fileInfo("a.md"));
		expect(ed.getValue()).toBe("## 概述\n## 2024 总结");
		const frag = Notice.lastFragment!;
		expect(frag.children).toHaveLength(1);
		frag.children[0].click();
		expect(Modal.instances).toHaveLength(1);
		const modal = Modal.instances[0] as unknown as { keepLines: Set<number> };
		expect([...modal.keepLines]).toEqual([1]);
	});

	it("H23：清除命令跳过存疑，点「检查…」打开的预览框只剥不套模板", () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}概述\n## 2024 总结`);
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.runClearNumbering(ed, fileInfo("a.md"));
		expect(ed.getValue()).toContain("## 概述\n## 2024 总结");
		Notice.lastFragment!.children[0].click();
		const modal = Modal.instances[0] as unknown as {
			options: { renumbers?: boolean };
			onConfirm: (keepLines: ReadonlySet<number>) => void;
		};
		expect(modal.options.renumbers).toBe(false);
		// 真机实测：原提示末尾的「。」要去掉再接后半句，不能读成「…恢复接管。；另有 …」。
		expect(Notice.messages.join("\n")).not.toMatch(/[。.]\s*[；;。.]/);
		modal.onConfirm(new Set());
		expect(ed.getValue()).toContain("## 概述\n## 总结");
		expect(ed.getValue()).not.toContain(WORD_JOINER);
	});

	it("点击时该文件已不在任何已打开的标签页：提示改为重新打开，不抛错、不开确认框", async () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor("## 1 红米");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		const link = Notice.lastFragment!.children[0];

		setActiveView(null); // 模拟该文件的标签页已关闭。
		expect(() => link.click()).not.toThrow();
		expect(Modal.instances).toHaveLength(0);
		expect(Notice.messages).toContain("该文件已不在任何标签页中，请重新打开后再清理");
	});

	it("点击时内容已不含外来编号（用户已自行清理）：提示无可清理，不开确认框", async () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor("## 1 红米");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.renumberOnOpen({ path: "a.md" });
		await flushPromises();
		const link = Notice.lastFragment!.children[0];

		ed.setValue("## 红米"); // 点击前用户已手动清理干净。
		link.click();
		expect(Modal.instances).toHaveLength(0);
		expect(Notice.messages).toContain("当前文件无可清理的外来编号");
	});
});

describe("strippableAffixes：把全模板前后缀并集接进重排（方案 A）", () => {
	it("收集全部模板各级在用的前后缀并集，并恒含空串", () => {
		const { p } = makePlugin({ allTemplates: [DEFAULT_TEMPLATE, prefixTemplate()] });
		const { prefixes, suffixes } = p.strippableAffixes();
		expect(prefixes).toContain("");
		expect(prefixes).toContain("第");
		expect(suffixes).toContain("");
	});

	it("方案A（0.6.6）：插件写出的「第1 ⁠」前缀（带 WJ）切到无前缀模板后被剥净（WJ 定界，与并集无关）", () => {
		// 0.6.6 起常规重排只认 WJ 边界：`## 第1 ⁠标题` 是插件写过的（带 WJ）→ WJ 精确剥 → 重排成 `## 1 ⁠标题`。
		// （strippableAffixes 并集现仅用于「清除编号」命令，不再参与常规重排。）
		const { p } = makePlugin({ allTemplates: [DEFAULT_TEMPLATE, prefixTemplate()] });
		const ed = new FakeEditor(`## ${WORD_JOINER}第1 ${WORD_JOINER}标题`);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}标题`);
	});
});

describe("Backlink 同步（M7，opt-in，见 spec.md §3.12）", () => {
	it("编号改写标题后更新别处指向它的内部链接（updateBacklinks 开）", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			vaultFiles: { "b.md": "见 [[a#简介]] 一节。" },
		});
		const ed = new FakeEditor("## 简介");
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		await flushPromises();
		// 目标文件正常编号。
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}简介`);
		// 引用文件的链接锚点被更新，**保留 WJ**（字节对齐含 WJ 的标题，确保 Obsidian 能解析）。
		expect(vaultFiles.get("b.md")).toBe(`见 [[a#${WORD_JOINER}1 ${WORD_JOINER}简介]] 一节。`);
		expect(Notice.messages).toContain("已更新 1 处内部链接");
	});

	it("默认关（updateBacklinks 关）：不触碰引用文件", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: false,
			vaultFiles: { "b.md": "见 [[a#简介]] 一节。" },
		});
		const ed = new FakeEditor("## 简介");
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		await flushPromises();
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}简介`);
		expect(vaultFiles.get("b.md")).toBe("见 [[a#简介]] 一节。"); // 未改
		expect(Notice.messages).not.toContain("已更新 1 处内部链接");
	});

	it("清除当前文件编号也同步链接（带前缀 → 裸标题）", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			vaultFiles: { "b.md": `跳到 [[a#1 简介]]。` },
		});
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}简介`);
		(p as unknown as { runClearNumbering(e: unknown, c: unknown): void }).runClearNumbering(
			ed,
			fileInfo("a.md"),
		);
		await flushPromises();
		// 1.0.15：清除顺带暂停（H13）——链接同步这一半不受影响。
		expect(ed.getValue()).toBe(
			["---", "obsidian-auto-headings: false", "---", "## 简介"].join("\n"),
		);
		expect(vaultFiles.get("b.md")).toBe("跳到 [[a#简介]]。");
	});

	it("标题文本未变（幂等触发）：不产生链接改动、不弹 Notice", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			vaultFiles: { "b.md": "见 [[a#1 简介]]。" },
		});
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}简介`); // 已是正确编号
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe("见 [[a#1 简介]]。");
		expect(Notice.messages).not.toContain("已更新 1 处内部链接");
	});

	it("M14：纯文本改名（编号不变、无写回）也同步链接（对照快照基线），且链式改名连续有效", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			vaultFiles: { "b.md": `见 [[a#1 ${WORD_JOINER}细目甲]]。` },
		});
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}细目甲`);
		// 第一次触发：内容已是正确编号，无写回，但播种快照基线。
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe(`见 [[a#1 ${WORD_JOINER}细目甲]]。`); // 尚无改名

		// 用户只改标题正文（编号不变）→ 防抖自动触发：编号无变化、不发事务，但链接被同步。
		ed.setValue(`## ${WORD_JOINER}1 ${WORD_JOINER}细目甲改名`);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(ed.txnCount).toBe(0); // 编号侧确实无写回
		expect(vaultFiles.get("b.md")).toBe(`见 [[a#${WORD_JOINER}1 ${WORD_JOINER}细目甲改名]]。`);
		expect(Notice.messages).toContain("已更新 1 处内部链接");

		// 快照已刷新：再改一次名，链接继续跟上（链式）。
		ed.setValue(`## ${WORD_JOINER}1 ${WORD_JOINER}细目乙`);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe(`见 [[a#${WORD_JOINER}1 ${WORD_JOINER}细目乙]]。`);
	});

	it("M15：文本与编号同时变（改名命中白名单致前缀剥除）：链接一步同步到位", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			vaultFiles: { "b.md": `见 [[a#1 ${WORD_JOINER}甲]]。` },
		});
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}甲`);
		p.runImmediateRenumber(ed, fileInfo("a.md")); // 播种基线
		await flushPromises();

		// 用户把标题改成默认白名单词「附录」→ 触发后前缀被剥（文本与编号同轮变化）。
		ed.setValue(`## ${WORD_JOINER}1 ${WORD_JOINER}附录`);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(ed.getValue()).toBe("## 附录");
		expect(vaultFiles.get("b.md")).toBe("见 [[a#附录]]。");
	});

	it("结构变化（新增标题）：快照口径保守回退，编号侧改名仍正常同步", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			vaultFiles: { "b.md": `见 [[a#1 ${WORD_JOINER}乙]]。` },
		});
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}乙`);
		p.runImmediateRenumber(ed, fileInfo("a.md")); // 播种基线
		await flushPromises();

		// 用户在最上方新增标题（结构变化：1 个标题 → 2 个）→ 乙 的编号 1→2。
		ed.setValue(["## 新章", `## ${WORD_JOINER}1 ${WORD_JOINER}乙`].join("\n"));
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(ed.getValue()).toBe(
			[`## ${WORD_JOINER}1 ${WORD_JOINER}新章`, `## ${WORD_JOINER}2 ${WORD_JOINER}乙`].join(
				"\n",
			),
		);
		// 按序配对不安全（快照 1 个标题 vs 现 2 个）→ 回退「编号前→编号后」，编号改名仍同步。
		expect(vaultFiles.get("b.md")).toBe(`见 [[a#${WORD_JOINER}2 ${WORD_JOINER}乙]]。`);
	});

	it("M14 × 开关关：纯文本改名也不触碰引用文件（快照维护不代表同步）", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: false,
			vaultFiles: { "b.md": `见 [[a#1 ${WORD_JOINER}甲]]。` },
		});
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}甲`);
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		await flushPromises();
		ed.setValue(`## ${WORD_JOINER}1 ${WORD_JOINER}甲改`);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe(`见 [[a#1 ${WORD_JOINER}甲]]。`); // 未改
	});

	it("已知限制实修：同文件内链 [[#锚点]] 随清除编号一起原子写回（spec §3.12）", async () => {
		const { p } = makePlugin({ updateBacklinks: true });
		// 正文里一条指向本文件自己标题的 TOC 式链接（本文件既是编辑目标又是引用方）。
		const ed = new FakeEditor(
			[`## ${WORD_JOINER}1 ${WORD_JOINER}简介`, `见 [[#1 ${WORD_JOINER}简介]]。`].join("\n"),
		);
		(p as unknown as { runClearNumbering(e: unknown, c: unknown): void }).runClearNumbering(
			ed,
			fileInfo("a.md"),
		);
		await flushPromises();
		// 标题、自链接与暂停开关（1.0.15 H13）在**同一次**事务里一起改写——不依赖异步 vault.process。
		expect(ed.getValue()).toBe(
			["---", "obsidian-auto-headings: false", "---", "## 简介", "见 [[#简介]]。"].join("\n"),
		);
		expect(ed.txnCount).toBe(1);
		expect(Notice.messages.some((m) => m.includes("已清除编号"))).toBe(true);
	});

	it("同文件内链竞态回归：即便 metadataCache 把本文件自身也列为引用方，也不再走 vault.process（避免读盘覆盖未落盘的编辑器内容）", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			selfBacklink: true,
			// 模拟磁盘/vault 缓存里的「未落盘」旧内容（本次编辑器事务尚未被 Obsidian 自动保存）。
			vaultFiles: { "a.md": "STALE-ON-DISK-SENTINEL" },
		});
		const ed = new FakeEditor(
			[`## ${WORD_JOINER}1 ${WORD_JOINER}简介`, `见 [[#1 ${WORD_JOINER}简介]]。`].join("\n"),
		);
		(p as unknown as { runClearNumbering(e: unknown, c: unknown): void }).runClearNumbering(
			ed,
			fileInfo("a.md"),
		);
		await flushPromises();
		// 编辑器内容正确、原子写回（含 1.0.15 的暂停开关，H13）。
		expect(ed.getValue()).toBe(
			["---", "obsidian-auto-headings: false", "---", "## 简介", "见 [[#简介]]。"].join("\n"),
		);
		expect(ed.txnCount).toBe(1);
		// 关键断言：本文件自身这一支不再经 vault.process 读改写——vaultFiles 里的「陈旧磁盘内容」
		// 岿然不动。若回归到旧实现（把自身也交给 vault.process），这里会被改写、且可能覆盖式地
		// 把编辑器刚写入的内容冲掉（对应用户报告的「提示已清除但文件不变」）。
		expect(vaultFiles.get("a.md")).toBe("STALE-ON-DISK-SENTINEL");
	});
});

describe("属性里的链接与反查并集（testplan M29 / M32，见 spec.md §3.12）", () => {
	const withProperty = (link: string) =>
		["---", `related: "${link}"`, "---", "正文。"].join("\n");
	const numberedLink = `[[a#${WORD_JOINER}1 ${WORD_JOINER}简介]]`;

	it("只在属性里引用的文件：编号后属性里的链接随之更新（M29 接线）", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			vaultFiles: { "b.md": withProperty("[[a#简介]]") },
		});
		p.runImmediateRenumber(new FakeEditor("## 简介"), fileInfo("a.md"));
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe(withProperty(numberedLink));
		expect(Notice.messages).toContain("已更新 1 处内部链接");
	});

	it("getBacklinksForFile 漏报、公开的 resolvedLinks 列出：仍同步（M32）", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			vaultFiles: { "b.md": withProperty("[[a#简介]]") },
			backlinkSources: [],
			resolvedLinks: { "b.md": { "a.md": 1 } },
		});
		p.runImmediateRenumber(new FakeEditor("## 简介"), fileInfo("a.md"));
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe(withProperty(numberedLink));
	});

	it("getBacklinksForFile 缺失：靠 resolvedLinks 照样同步（M32）", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			vaultFiles: { "b.md": "见 [[a#简介]]。" },
			noBacklinkApi: true,
			resolvedLinks: { "b.md": { "a.md": 1 }, "c.md": { "x.md": 1 } },
		});
		p.runImmediateRenumber(new FakeEditor("## 简介"), fileInfo("a.md"));
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe(`见 ${numberedLink}。`);
		expect(Notice.messages).toContain("已更新 1 处内部链接");
	});

	it("两路都列出同一文件、也都列出目标自身：各只处理一次，自链接仍随主事务折叠（计数不翻倍）", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			selfBacklink: true,
			vaultFiles: { "b.md": "见 [[a#简介]]。" },
			resolvedLinks: { "b.md": { "a.md": 2 }, "a.md": { "a.md": 1 } },
		});
		const ed = new FakeEditor(["## 简介", "见 [[#简介]]。"].join("\n"));
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		await flushPromises();
		expect(ed.getValue()).toBe(
			[
				`## ${WORD_JOINER}1 ${WORD_JOINER}简介`,
				`见 [[#${WORD_JOINER}1 ${WORD_JOINER}简介]]。`,
			].join("\n"),
		);
		expect(ed.txnCount).toBe(1);
		expect(vaultFiles.get("b.md")).toBe(`见 ${numberedLink}。`);
		expect(Notice.messages).toContain("已更新 2 处内部链接");
	});
});

describe("子树白名单经自动触发路径生效（WL-int：引擎+触发接线正确，问题在模板解析口径）", () => {
	function subtreeTpl(): Template {
		return { ...DEFAULT_TEMPLATE, whitelist: [{ text: "附录", match: "subtree" }] };
	}

	it("当前文件解析到的模板带『附录』子树白名单 → 附录及其子标题不被编号", () => {
		const { p, setTemplate, setActiveView } = makePlugin();
		setTemplate(subtreeTpl()); // 「默认」模板带子树白名单（file a.md 经 / 根规则解析到它）
		const ed = new FakeEditor(
			["## 甲", "## 乙", "## 附录", "### 命名", "### 你你你主任"].join("\n"),
		);
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.getValue()).toBe(
			[
				`## ${WORD_JOINER}1 ${WORD_JOINER}甲`,
				`## ${WORD_JOINER}2 ${WORD_JOINER}乙`,
				"## 附录", // 子树根：豁免、不占槽位
				"### 命名", // 子树子标题：一并豁免
				"### 你你你主任",
			].join("\n"),
		);
		// 幂等：再次触发不变。
		const after = ed.getValue();
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.getValue()).toBe(after);
	});

	it("机制说明：文件解析到的模板**没有**该白名单 → 标题被编号（预览口径不一致的根因）", () => {
		// a.md 经 / 根规则解析到「默认」；把「默认」设成**无白名单**的干净模板（去掉内置结构词表，
		// 并用一个不在默认词表里的词「方法」作子树根），另有个带白名单的「学术」但 a.md 用不到它。
		const cleanDefault: Template = { ...DEFAULT_TEMPLATE, whitelist: [] };
		const academic: Template = {
			...DEFAULT_TEMPLATE,
			name: "学术",
			whitelist: [{ text: "方法", match: "subtree" }],
		};
		const { p, setTemplate, setActiveView } = makePlugin({
			allTemplates: [cleanDefault, academic],
			pathRules: [{ pattern: "/", template: "默认" }],
		});
		setTemplate(cleanDefault); // 「默认」= 无白名单
		const ed = new FakeEditor(["## 方法", "### 步骤"].join("\n"));
		setActiveView({ editor: ed, file: { path: "a.md" } });
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		// 用「默认」编号 → 都被编号（即便在「学术」面板里预览会显示豁免，故面板需提示模板不一致）。
		expect(ed.getValue()).toBe(
			`## ${WORD_JOINER}1 ${WORD_JOINER}方法\n### ${WORD_JOINER}1.1 ${WORD_JOINER}步骤`,
		);
	});
});

describe("Backlink 曝光度（0.7.11：默认开 + 首次说明 Notice，见 spec.md §3.12）", () => {
	it("首次实际改写引用文件时弹一次说明 Notice，之后只弹常规计数 Notice", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			vaultFiles: { "b.md": "见 [[a#简介]]。" },
		});
		const ed = new FakeEditor("## 简介");
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe(`见 [[a#${WORD_JOINER}1 ${WORD_JOINER}简介]]。`);
		// 首次：说明 Notice 恰好一次，并持久化标记。
		expect(Notice.messages.filter((m) => m.includes("本提示只出现一次")).length).toBe(1);
		expect(p.settings.backlinksIntroShown).toBe(true);

		// 第二次同步（纯文本改名）：常规计数 Notice 有、说明 Notice 不再弹。
		Notice.messages.length = 0;
		ed.setValue(`## ${WORD_JOINER}1 ${WORD_JOINER}简介二`);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(Notice.messages).toContain("已更新 1 处内部链接");
		expect(Notice.messages.filter((m) => m.includes("本提示只出现一次")).length).toBe(0);
	});
});

describe("Backlink 独立于编号模板的触发（CR-18，M20–M25，1.0.9 起随 updateBacklinks 全局生效，见 spec.md §3.12）", () => {
	it("M20：无模板文件标题改名 → 同步链接，且从不写入编号前缀", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			pathRules: [], // 无模板可用。
			vaultFiles: { "b.md": "见 [[a#甲]]。" },
		});
		const ed = new FakeEditor("## 甲");
		p.scheduleRenumber(ed, fileInfo("a.md")); // 播种快照基线。
		vi.advanceTimersByTime(300);
		await flushPromises();

		ed.setValue("## 甲改");
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(ed.getValue()).toBe("## 甲改"); // 编辑器内容不含任何编号前缀 / WJ。
		expect(vaultFiles.get("b.md")).toBe("见 [[a#甲改]]。");
		expect(Notice.messages).toContain("已更新 1 处内部链接");
	});

	it("M21：全局自动编号关且未 fm:true（文件命中模板） → 不写编号，链接仍同步", async () => {
		const { p, vaultFiles } = makePlugin({
			autoNumber: false, // 全局自动编号关，文件也未 fm:true 强制。
			updateBacklinks: true,
			vaultFiles: { "b.md": "见 [[a#甲]]。" },
		});
		const ed = new FakeEditor("## 甲");
		p.scheduleRenumber(ed, fileInfo("a.md")); // 播种快照基线。
		vi.advanceTimersByTime(300);
		await flushPromises();

		ed.setValue("## 甲改");
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(ed.getValue()).toBe("## 甲改"); // 全局开关关：不写编号。
		expect(vaultFiles.get("b.md")).toBe("见 [[a#甲改]]。"); // 独立路径仍同步链接。
	});

	// M22 原为「fm:false 优先——显式关闭该文件时连链接也不同步」。1.0.15 有意收窄该键的含义为
	// 「不自动**编号**」（testplan I8）：清除编号命令自此会写 fm:false 来真正止住重编号（H13），
	// 若链接同步跟着停，等于用一次清除编号换掉了插件的第一价值。要彻底静默改用 updateBacklinks。
	it("M22（1.0.15 改）：fm:false 只关编号，不关链接同步", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			pathRules: [],
			vaultFiles: { "b.md": "见 [[a#甲]]。" },
		});
		const fm = "---\nobsidian-auto-headings: false\n---\n## 甲";
		const ed = new FakeEditor(fm);
		p.scheduleRenumber(ed, fileInfo("a.md")); // 播种快照基线（独立触发路径够格）。
		vi.advanceTimersByTime(300);
		await flushPromises();

		ed.setValue(fm.replace("## 甲", "## 甲改"));
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe("见 [[a#甲改]]。"); // 链接照常同步。
		expect(ed.getValue()).not.toContain(WORD_JOINER); // 但一个编号也没写进去。
	});

	it("M23：依赖总开关——updateBacklinks 关时，无模板文件标题改名不触发编号也不同步链接", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: false,
			pathRules: [],
			vaultFiles: { "b.md": "见 [[a#甲]]。" },
		});
		const ed = new FakeEditor("## 甲");
		p.scheduleRenumber(ed, fileInfo("a.md")); // 播种快照基线（无模板不影响快照维护）。
		vi.advanceTimersByTime(300);
		await flushPromises();

		ed.setValue("## 甲改");
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(ed.txnCount).toBe(0); // 未写入任何编号。
		expect(vaultFiles.get("b.md")).toBe("见 [[a#甲]]。"); // 链接未同步。
	});

	it("M24：清库进行中（vaultClearInProgress）压制独立触发", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			pathRules: [],
			vaultFiles: { "b.md": "见 [[a#甲]]。" },
		});
		const ed = new FakeEditor("## 甲");
		p.scheduleRenumber(ed, fileInfo("a.md")); // 播种快照基线。
		vi.advanceTimersByTime(300);
		await flushPromises();

		// 直接置位「清库进行中」标志，模拟批量写回期间恰好触发了别的已打开文件的 editor-change
		// （与 `clearAllVaultNumbering` 内部时序解耦，聚焦断言 `shouldBacklinkStandaloneTrigger` 的压制）。
		p.vaultClearInProgress = true;
		ed.setValue("## 甲改");
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe("见 [[a#甲]]。"); // 清库期间未被独立触发同步。

		// 清库结束后恢复：同一次改动继续能被独立触发看见（不是永久卡死）。
		p.vaultClearInProgress = false;
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe("见 [[a#甲改]]。");
	});

	it("M25：常规路径优先，命中模板时不重复同步（只走 applyRenumber 一次）", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			vaultFiles: { "b.md": "见 [[a#甲]]。" },
		});
		const ed = new FakeEditor("## 甲");
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}甲`); // 常规编号正常写入。
		expect(vaultFiles.get("b.md")).toBe(`见 [[a#${WORD_JOINER}1 ${WORD_JOINER}甲]]。`);
		// 只弹一次计数 Notice（未被独立触发重复处理导致计数翻倍或二次 Notice）。
		expect(Notice.messages.filter((m) => m.includes("已更新")).length).toBe(1);
	});
});

describe("清除全库编号（敏感操作 TAB，0.7.11：清除期间压制自动编号）", () => {
	it("清除全库：剥净各文件前缀、取消待处理防抖（清掉的编号不被编回去）", async () => {
		const { p, vaultFiles } = makePlugin({
			vaultFiles: {
				"a.md": `## ${WORD_JOINER}1 ${WORD_JOINER}甲\n### ${WORD_JOINER}1.1 ${WORD_JOINER}子`,
				"b.md": "## 乙", // 无前缀，不应被计入修改数。
			},
		});
		// 用户正在编辑 a.md：防抖计时器已挂起。
		const ed = new FakeEditor("## 甲");
		p.scheduleRenumber(ed, fileInfo("a.md"));

		await p.clearAllVaultNumbering();
		expect(vaultFiles.get("a.md")).toBe("## 甲\n### 子");
		expect(vaultFiles.get("b.md")).toBe("## 乙");
		expect(Notice.messages).toContain("已清除全库编号（共修改 1 个文件）");

		// 挂起的防抖已被取消：计时器到期后编辑器不被写回。
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(0);
	});

	it("H24：清除全库只清插件编号，手写编号一个字节不动，提示报篇数", async () => {
		const mixed = `## ${WORD_JOINER}1 ${WORD_JOINER}概述\n## 一、背景\n## 二、方法\n## 2024 总结`;
		const handwritten = "## 1. 引言\n## 2. 方法";
		const { p, vaultFiles } = makePlugin({
			vaultFiles: {
				"plugin.md": `## ${WORD_JOINER}1 ${WORD_JOINER}甲`,
				"mixed.md": mixed,
				"hand.md": handwritten,
				"unsure.md": "## 30 秒版\n## 背景", // 只有存疑：不算带手写编号
			},
		});
		await p.clearAllVaultNumbering();
		expect(vaultFiles.get("plugin.md")).toBe("## 甲");
		expect(vaultFiles.get("mixed.md")).toBe("## 概述\n## 一、背景\n## 二、方法\n## 2024 总结");
		expect(vaultFiles.get("hand.md")).toBe(handwritten);
		expect(
			Notice.messages.some((m) => /共修改 2 个文件.*另有 2 个文件带手写编号/.test(m)),
		).toBe(true);
	});

	it("H7（0.7.17）：清除全库前先持久关闭「全局自动编号」——清完不会一编辑又被编回去", async () => {
		const { p, vaultFiles } = makePlugin({
			vaultFiles: { "a.md": `## ${WORD_JOINER}1 ${WORD_JOINER}甲` },
		});
		expect(p.settings.autoNumber).toBe(true); // 前置：默认开。

		await p.clearAllVaultNumbering();
		expect(vaultFiles.get("a.md")).toBe("## 甲");
		expect(p.settings.autoNumber).toBe(false); // 开关已持久关闭。

		// 清库后继续编辑：自动路径被关闭的开关门控，不再编号。
		const ed = new FakeEditor("## 甲");
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(0);
	});
});

describe("H20（1.3.0）：清除全库的「同时关闭自动编号」勾选项", () => {
	it("取消勾选：只清不关，全局自动编号保持开启", async () => {
		const { p, vaultFiles } = makePlugin({
			vaultFiles: { "a.md": `## ${WORD_JOINER}1 ${WORD_JOINER}甲` },
		});
		await p.clearAllVaultNumbering(false);
		expect(vaultFiles.get("a.md")).toBe("## 甲");
		expect(p.settings.autoNumber).toBe(true);
	});
});

describe("M12：固化编号并交还所有权（敏感操作 TAB，testplan H9–H11）", () => {
	it("H9：编号保留为普通文本，全库 WJ 归零——**链接锚点里的一并剥净**，内链不断", async () => {
		// 这条是本功能的核心不变量：displayAnchor 刻意把 WJ 写进 [[file#锚点]]，只剥标题行
		// 会让链接侧仍带 WJ、与标题字节对不上 → 全库内链集体断链。两侧必须同步归零。
		const { p, vaultFiles } = makePlugin({
			vaultFiles: {
				"a.md": `## ${WORD_JOINER}1 ${WORD_JOINER}甲\n### ${WORD_JOINER}1.1 ${WORD_JOINER}子`,
				"b.md": `见 [[a#${WORD_JOINER}1 ${WORD_JOINER}甲]] 一节。`,
				"c.md": "## 从没被编号过", // 无 WJ，不应被计入修改数。
			},
		});

		await p.freezeVaultNumbering();

		// 编号原样保留、只掉标记
		expect(vaultFiles.get("a.md")).toBe("## 1 甲\n### 1.1 子");
		// 链接侧同步归零 ⇒ 与标题字节一致 ⇒ 仍解析得到
		expect(vaultFiles.get("b.md")).toBe("见 [[a#1 甲]] 一节。");
		expect(vaultFiles.get("c.md")).toBe("## 从没被编号过");
		// 全库不残留任何标记
		for (const content of vaultFiles.values()) {
			expect(content).not.toContain(WORD_JOINER);
		}
		expect(p.settings.retired).toBe(true);
	});

	it("H10：离场后连 frontmatter `true` 的文件也不再自动编号（硬闸凌驾于 fm 开关）", async () => {
		// 只关 autoNumber 是不够的：fm:true 本就绕开全局开关，会把已成普通文本的编号叠成双重编号。
		const { p } = makePlugin({ vaultFiles: { "a.md": `## ${WORD_JOINER}1 ${WORD_JOINER}甲` } });
		await p.freezeVaultNumbering();

		const ed = new FakeEditor("---\nobsidian-auto-headings: true\n---\n## 甲");
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(0);
	});

	it("H10：离场刻意**不动** autoNumber——那是用户偏好，恢复接管时不该要他重设", async () => {
		const { p } = makePlugin({ vaultFiles: { "a.md": `## ${WORD_JOINER}1 ${WORD_JOINER}甲` } });
		expect(p.settings.autoNumber).toBe(true);
		await p.freezeVaultNumbering();
		expect(p.settings.autoNumber).toBe(true); // 与 clearAllVaultNumbering（H7）刻意不同
		expect(p.settings.retired).toBe(true);
	});

	it("H11：恢复接管后，固化过的编号被既有迁移守卫接住（不叠成双重编号）", async () => {
		const { p } = makePlugin({ vaultFiles: { "a.md": `## ${WORD_JOINER}1 ${WORD_JOINER}甲` } });
		await p.freezeVaultNumbering();
		await p.resumeFromRetired();
		expect(p.settings.retired).toBe(false);

		// 固化后的 `## 1 甲` 已无 WJ ⇒ 对插件来说就是「外来编号」⇒ guardForeignNumbering 命中、
		// 跳过自动写入（而不是在 `1 甲` 左边再叠一个 `1 `）。恢复路径不必新建机制。
		const ed = new FakeEditor("## 1 甲");
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(0);
	});

	it("固化期间挂起的防抖被取消，刚固化的内容不会被立刻编回去", async () => {
		const { p } = makePlugin({
			vaultFiles: { "a.md": `## ${WORD_JOINER}1 ${WORD_JOINER}甲` },
		});
		const ed = new FakeEditor("## 甲");
		p.scheduleRenumber(ed, fileInfo("a.md"));

		await p.freezeVaultNumbering();
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(0);
	});
});

describe("H8/H17–H19：清除全库 / 固化全库改走批量通道 batchRewrite（1.2.0）", () => {
	it("H8：清除全库时某文件正被打开、编辑器内容与磁盘不同——按编辑器内容改写，不经 vault 写回", async () => {
		const { p, vaultFiles, setLeaves } = makePlugin({
			vaultFiles: { "a.md": `## ${WORD_JOINER}1 ${WORD_JOINER}落盘旧内容` },
		});
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}编辑器新内容`);
		setLeaves([{ editor: ed, file: { path: "a.md" } }]);

		await p.clearAllVaultNumbering();

		expect(ed.getValue()).toBe("## 编辑器新内容");
		expect(ed.txnCount).toBe(1);
		// 磁盘侧未被读改写覆盖——未落盘的编辑器内容才是真正要保留的那份。
		expect(vaultFiles.get("a.md")).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}落盘旧内容`);
		expect(Notice.messages).toContain("已清除全库编号（共修改 1 个文件）");
	});

	it("H8/H19：固化全库时某文件正被打开、编辑器内容与磁盘不同——按编辑器内容改写，不经 vault 写回", async () => {
		const { p, vaultFiles, setLeaves } = makePlugin({
			vaultFiles: { "a.md": `## ${WORD_JOINER}1 ${WORD_JOINER}落盘旧内容` },
		});
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}编辑器新内容`);
		setLeaves([{ editor: ed, file: { path: "a.md" } }]);

		await p.freezeVaultNumbering();

		expect(ed.getValue()).toBe("## 1 编辑器新内容");
		expect(ed.txnCount).toBe(1);
		expect(vaultFiles.get("a.md")).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}落盘旧内容`);
		expect(Notice.messages).toContain(
			"已固化编号并交还所有权（修改 1 个文件）；编号保留为普通文本，插件停止自动编号",
		);
	});

	it("H17：清除全库时同步内链——本文件自链接与别的文件的反链都跟着更新，只弹一次合计 Notice", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: true,
			vaultFiles: {
				"a.md": [
					`## ${WORD_JOINER}1 ${WORD_JOINER}简介`,
					`见 [[#1 ${WORD_JOINER}简介]]。`,
				].join("\n"),
				"b.md": "跳到 [[a#1 简介]]。",
			},
		});

		await p.clearAllVaultNumbering();

		expect(vaultFiles.get("a.md")).toBe(["## 简介", "见 [[#简介]]。"].join("\n"));
		expect(vaultFiles.get("b.md")).toBe("跳到 [[a#简介]]。");
		expect(Notice.messages).toContain("已清除全库编号（共修改 1 个文件）");
		// 自链接 1 处 + 跨文件反链 1 处，合并汇总为一条 Notice（不逐文件弹）。
		const linkNotices = Notice.messages.filter((m) => /^已更新 \d+ 处内部链接$/.test(m));
		expect(linkNotices).toEqual(["已更新 2 处内部链接"]);
	});

	it("H17：「同步内部链接」关闭时，清除全库不触碰任何链接（与其他改写路径一致）", async () => {
		const { p, vaultFiles } = makePlugin({
			updateBacklinks: false,
			vaultFiles: {
				"a.md": [
					`## ${WORD_JOINER}1 ${WORD_JOINER}简介`,
					`见 [[#1 ${WORD_JOINER}简介]]。`,
				].join("\n"),
				"b.md": "跳到 [[a#1 简介]]。",
			},
		});

		await p.clearAllVaultNumbering();

		// 标题本身仍被清除（与开关无关），但链接原样不动。
		expect(vaultFiles.get("a.md")).toBe(
			["## 简介", `见 [[#1 ${WORD_JOINER}简介]]。`].join("\n"),
		);
		expect(vaultFiles.get("b.md")).toBe("跳到 [[a#1 简介]]。");
		expect(Notice.messages.some((m) => /^已更新 \d+ 处内部链接$/.test(m))).toBe(false);
	});

	it("H18：Backlink 同步的引用方正被打开——走它的编辑器写入，不读盘覆盖未落盘的改动；未打开的引用方仍走 vault.process", async () => {
		const { p, vaultFiles, setLeaves } = makePlugin({
			updateBacklinks: true,
			vaultFiles: {
				// a.md 磁盘上是陈旧内容：编辑器里另有未落盘的改动（模拟批量改写通道里 A 刚被编辑器
				// 事务改写、尚未被 Obsidian 自动保存的那个窗口，与 foldSelfBacklinks 同源竞态）。
				"a.md": "STALE-ON-DISK-SENTINEL 见 [[b#简介]]。",
				"c.md": "另见 [[b#简介]]。", // 未打开，走 vault.process 照旧生效。
			},
		});
		const aEd = new FakeEditor("编辑器里未落盘的改动 见 [[b#简介]]。");
		setLeaves([{ editor: aEd, file: { path: "a.md" } }]);

		const bEd = new FakeEditor("## 简介");
		p.runImmediateRenumber(bEd, fileInfo("b.md"));
		await flushPromises();

		expect(bEd.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}简介`);
		// a.md 走它自己的编辑器事务——磁盘上的陈旧内容岿然不动。
		expect(aEd.getValue()).toBe(
			`编辑器里未落盘的改动 见 [[b#${WORD_JOINER}1 ${WORD_JOINER}简介]]。`,
		);
		expect(aEd.txnCount).toBe(1);
		expect(vaultFiles.get("a.md")).toBe("STALE-ON-DISK-SENTINEL 见 [[b#简介]]。");
		// c.md 未打开，照旧走 vault.process。
		expect(vaultFiles.get("c.md")).toBe(`另见 [[b#${WORD_JOINER}1 ${WORD_JOINER}简介]]。`);
		expect(Notice.messages).toContain("已更新 2 处内部链接");
	});

	it("H18（批量清除场景）：A、B 都打开时，B 的标题变化经 A 的编辑器同步，不覆盖 A 未落盘的改动", async () => {
		const { p, vaultFiles, setLeaves } = makePlugin({
			updateBacklinks: true,
			vaultFiles: { "a.md": "STALE-A-ON-DISK", "b.md": "STALE-B-ON-DISK" },
		});
		const aEd = new FakeEditor(`编辑器里未落盘的改动 见 [[b#1 ${WORD_JOINER}乙]]。`);
		const bEd = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}乙`);
		setLeaves([
			{ editor: aEd, file: { path: "a.md" } },
			{ editor: bEd, file: { path: "b.md" } },
		]);

		await p.clearAllVaultNumbering();

		expect(bEd.getValue()).toBe("## 乙");
		expect(aEd.getValue()).toBe("编辑器里未落盘的改动 见 [[b#乙]]。");
		expect(vaultFiles.get("a.md")).toBe("STALE-A-ON-DISK");
		expect(vaultFiles.get("b.md")).toBe("STALE-B-ON-DISK");
	});

	it("H19：已打开文件固化时，标题与链接锚点的 WJ 一并剥净（编辑器事务分支语义不回归）", async () => {
		const { p, vaultFiles, setLeaves } = makePlugin({
			vaultFiles: { "a.md": "STALE-ON-DISK" },
		});
		const ed = new FakeEditor(
			[`## ${WORD_JOINER}1 ${WORD_JOINER}甲`, `见 [[#1 ${WORD_JOINER}甲]]。`].join("\n"),
		);
		setLeaves([{ editor: ed, file: { path: "a.md" } }]);

		await p.freezeVaultNumbering();

		expect(ed.getValue()).toBe(["## 1 甲", "见 [[#1 甲]]。"].join("\n"));
		expect(ed.getValue()).not.toContain(WORD_JOINER);
		expect(vaultFiles.get("a.md")).toBe("STALE-ON-DISK");
	});

	it("H19：固化后快照清空（改走批量通道不影响这个既有语义）", async () => {
		const { p } = makePlugin({ vaultFiles: { "a.md": "## 甲" } });
		const ed = new FakeEditor("## 甲");
		p.runImmediateRenumber(ed, fileInfo("a.md")); // 播种一条快照基线。
		const snapshots = (p as unknown as { headingSnapshots: Map<string, unknown> })
			.headingSnapshots;
		expect(snapshots.size).toBeGreaterThan(0);

		await p.freezeVaultNumbering();

		expect(snapshots.size).toBe(0);
	});

	it("H19：retired 在任何文件写入之前已落盘（批量循环开始前即已提交）", async () => {
		const { p } = makePlugin({
			vaultFiles: { "a.md": `## ${WORD_JOINER}1 ${WORD_JOINER}甲` },
		});
		const app = (
			p as unknown as { app: { vault: { process: (...args: unknown[]) => unknown } } }
		).app;
		let retiredWhenWriting: boolean | undefined;
		const original = app.vault.process;
		app.vault.process = (...args: unknown[]) => {
			retiredWhenWriting = (p.settings as unknown as { retired?: boolean }).retired;
			return original(...args);
		};

		await p.freezeVaultNumbering();

		expect(retiredWhenWriting).toBe(true);
	});
});

describe("M12：「不编号」伪模板（testplan K15）与多文件批量重编号（K16）", () => {
	/** 根规则投「默认」+ `sub/` 文件夹规则投「不编号」伪模板。 */
	const noneRules = (): PathRule[] => [
		{ pattern: "/", template: "默认" },
		{ pattern: "sub/", template: NO_NUMBERING_TEMPLATE },
	];

	it("K15：解析命中「不编号」规则时无可用模板，且压过更泛的根规则", () => {
		const { p } = makePlugin({ pathRules: noneRules() });
		expect(p.getTemplateForFile("a.md")).not.toBeNull();
		expect(p.getTemplateForFile("sub/x.md")).toBeNull();
	});

	it("K15：自动路径对「不编号」路径静默跳过，已有编号冻结不动", () => {
		const { p } = makePlugin({ pathRules: noneRules() });
		const ed = new FakeEditor([`## ${WORD_JOINER}1 ${WORD_JOINER}旧章`, "## 新章"].join("\n"));
		p.scheduleRenumber(ed, fileInfo("sub/x.md"));
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(0); // 不重排、也不剥除已有编号（与 frontmatter false 同语义）。
	});

	it("K15：手动「立即重新编号」弹专用 Notice，而非误导性的「未匹配任何规则」", () => {
		const { p } = makePlugin({ pathRules: noneRules() });
		const ed = new FakeEditor("## 章");
		p.runImmediateRenumber(ed, fileInfo("sub/x.md"));
		expect(ed.txnCount).toBe(0);
		expect(Notice.messages).toContain("当前文件所在路径已设为「不编号」");
		expect(Notice.messages).not.toContain("当前文件未匹配任何路径规则，无法编号");
	});

	it("K16：批量重编号改写规则命中的未打开文件（vault 通道），并汇总完成 Notice", async () => {
		const { p, vaultFiles } = makePlugin({
			vaultFiles: {
				"a.md": "## 甲",
				"b.md": `## ${WORD_JOINER}1 ${WORD_JOINER}乙`, // 已是正确编号 → 无变化。
			},
		});
		await p.batchRenumberRule({ pattern: "/", template: "默认" });
		expect(vaultFiles.get("a.md")).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}甲`);
		expect(vaultFiles.get("b.md")).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}乙`);
		expect(Notice.messages).toContain("批量重编号完成：改写 1 个，无变化 1 个，跳过 0 个");
	});

	it("K16：每个文件用自己解析出的模板——「不编号」子规则接管的文件被跳过、内容冻结", async () => {
		const rules = noneRules();
		const { p, vaultFiles } = makePlugin({
			pathRules: rules,
			vaultFiles: { "a.md": "## 甲", "sub/x.md": "## 乙" },
		});
		await p.batchRenumberRule(rules[0]); // 点的是根规则的批量按钮，sub/x.md 也在其路径模式命中范围内。
		expect(vaultFiles.get("a.md")).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}甲`);
		expect(vaultFiles.get("sub/x.md")).toBe("## 乙"); // 不套用根模板，尊重更具体的「不编号」。
		expect(Notice.messages).toContain("批量重编号完成：改写 1 个，无变化 0 个，跳过 1 个");
	});

	it("K16：frontmatter false 与未接管外来编号的文件被跳过（J10 守卫同源）", async () => {
		const fmOff = ["---", "obsidian-auto-headings: false", "---", "## 甲"].join("\n");
		const foreign = "## 1 红米\n### 1.1 工艺";
		const { p, vaultFiles } = makePlugin({
			vaultFiles: { "off.md": fmOff, "foreign.md": foreign, "ok.md": "## 乙" },
		});
		await p.batchRenumberRule({ pattern: "/", template: "默认" });
		expect(vaultFiles.get("off.md")).toBe(fmOff);
		expect(vaultFiles.get("foreign.md")).toBe(foreign);
		expect(vaultFiles.get("ok.md")).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}乙`);
		expect(Notice.messages).toContain("批量重编号完成：改写 1 个，无变化 0 个，跳过 2 个");
	});

	it("K16：已打开的文件走编辑器单一事务，不经 vault 写回（无竞态覆盖）", async () => {
		const { p, vaultFiles, setLeaves } = makePlugin({
			vaultFiles: { "a.md": "## 落盘旧内容" },
		});
		const ed = new FakeEditor("## 编辑器新内容");
		setLeaves([{ editor: ed, file: { path: "a.md" } }]);
		await p.batchRenumberRule({ pattern: "/", template: "默认" });
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}编辑器新内容`);
		expect(ed.txnCount).toBe(1);
		expect(vaultFiles.get("a.md")).toBe("## 落盘旧内容"); // vault 侧未被读盘-写回竞态覆盖。
	});

	it("K16：规则未命中任何文件时直接 Notice、不做任何写入", async () => {
		const { p, vaultFiles } = makePlugin({ vaultFiles: { "a.md": "## 甲" } });
		await p.batchRenumberRule({ pattern: "nope/", template: "默认" });
		expect(vaultFiles.get("a.md")).toBe("## 甲");
		expect(Notice.messages).toContain("该规则当前未命中任何 Markdown 文件");
	});
});

describe("清除即暂停 / 重新编号即恢复（1.0.15，testplan H13–H16、I8）", () => {
	const numbered = [
		`## ${WORD_JOINER}1 ${WORD_JOINER}章`,
		"正文",
		`### ${WORD_JOINER}1.1 ${WORD_JOINER}节`,
	].join("\n");

	it("H13：文件仍会被自动重编号时，清除的同时写入 fm:false，且并入同一事务", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(numbered);
		p.runClearNumbering(ed, fileInfo("a.md"));

		const out = ed.getValue();
		expect(out).toBe(
			["---", "obsidian-auto-headings: false", "---", "## 章", "正文", "### 节"].join("\n"),
		);
		// 一次撤销即整体回退——暂停开关不能是第二条撤销记录。
		expect(ed.txnCount).toBe(1);
		expect(Notice.messages.some((m) => m.includes("暂停"))).toBe(true);
	});

	it("H13 回归：清除后再编辑，编号不会被编回去（此前本命令是摆设）", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(numbered);
		p.runClearNumbering(ed, fileInfo("a.md"));

		// 模拟用户继续敲字 → 走自动路径。
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);
		expect(ed.getValue()).toContain("## 章");
		expect(ed.getValue()).not.toContain(WORD_JOINER);
	});

	it("H14：文件本就不会被自动重编号（全局关）时只清除，不往文件里塞属性", () => {
		const { p } = makePlugin({ autoNumber: false });
		const ed = new FakeEditor(numbered);
		p.runClearNumbering(ed, fileInfo("a.md"));

		expect(ed.getValue()).toBe(["## 章", "正文", "### 节"].join("\n"));
		expect(ed.getValue()).not.toContain("obsidian-auto-headings");
	});

	it("H14：路径规则解析为「不编号」时同样不写属性", () => {
		const { p } = makePlugin({
			autoNumber: true,
			pathRules: [{ pattern: "/", template: NO_NUMBERING_TEMPLATE }],
		});
		const ed = new FakeEditor(numbered);
		p.runClearNumbering(ed, fileInfo("a.md"));
		expect(ed.getValue()).not.toContain("obsidian-auto-headings");
	});

	it("H15：「立即重新编号」移除 fm:false 并恢复接管；该键是唯一一项时整个块一并移除", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(
			["---", "obsidian-auto-headings: false", "---", "## 章"].join("\n"),
		);
		p.runImmediateRenumber(ed, fileInfo("a.md"));

		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}章`);
		expect(ed.txnCount).toBe(1);
		expect(Notice.messages.some((m) => m.includes("恢复"))).toBe(true);
	});

	it("H15：实时预览拒绝删 frontmatter 行的事务时退回两步——先写编号，再经 processFrontMatter 删暂停键", async () => {
		// 2026-10-23 真机实测：实时预览整笔丢弃删除 frontmatter 行的事务（插入不受影响），编号也跟着丢。
		class LivePreviewEditor extends FakeEditor {
			transaction(tx: Parameters<FakeEditor["transaction"]>[0]): void {
				if (tx.changes.some((c) => c.to && c.text === "" && c.from.line < 3)) {
					this.txnCount++;
					return; // 整笔丢弃
				}
				super.transaction(tx);
			}
		}
		const { p } = makePlugin({ autoNumber: true });
		const ed = new LivePreviewEditor(
			["---", "obsidian-auto-headings: false", "---", "## 章"].join("\n"),
		);
		const fm: Record<string, unknown> = { "obsidian-auto-headings": false };
		const processFrontMatter = vi.fn(
			async (_f: unknown, fn: (fm: Record<string, unknown>) => void) => fn(fm),
		);
		(
			p as unknown as { app: { fileManager: Record<string, unknown> } }
		).app.fileManager.processFrontMatter = processFrontMatter;
		const file = Object.assign(new MockTFile(), { path: "a.md" });
		p.runImmediateRenumber(ed, { file });
		await flushPromises();
		expect(ed.getValue()).toBe(
			[
				"---",
				"obsidian-auto-headings: false",
				"---",
				`## ${WORD_JOINER}1 ${WORD_JOINER}章`,
			].join("\n"),
		);
		expect(processFrontMatter).toHaveBeenCalledTimes(1);
		expect(fm).toEqual({});
		expect(Notice.messages).toContain("已重新编号，并恢复本文件的自动编号");
	});

	it("H15：frontmatter 还有别的键时只删这一行，保留其余属性", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(
			["---", "tags: [a]", "obsidian-auto-headings: false", "---", "## 章"].join("\n"),
		);
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		expect(ed.getValue()).toBe(
			["---", "tags: [a]", "---", `## ${WORD_JOINER}1 ${WORD_JOINER}章`].join("\n"),
		);
	});

	it("H15：fm 为 true（用户的文件级强制 opt-in）不在本命令管辖范围，原样保留", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(
			["---", "obsidian-auto-headings: true", "---", "## 章"].join("\n"),
		);
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		expect(ed.getValue()).toContain("obsidian-auto-headings: true");
	});

	it("H16：已有 frontmatter 且含其他键 → 在闭合符前插入一行，原有键序不动", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(
			["---", "tags: [a]", "---", `## ${WORD_JOINER}1 ${WORD_JOINER}章`].join("\n"),
		);
		p.runClearNumbering(ed, fileInfo("a.md"));
		expect(ed.getValue()).toBe(
			["---", "tags: [a]", "obsidian-auto-headings: false", "---", "## 章"].join("\n"),
		);
	});

	it("H16：已经是 false 时不重复写（此时也不该走「已暂停」文案）", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(
			[
				"---",
				"obsidian-auto-headings: false",
				"---",
				`## ${WORD_JOINER}1 ${WORD_JOINER}章`,
			].join("\n"),
		);
		p.runClearNumbering(ed, fileInfo("a.md"));
		const occurrences = ed.getValue().split("obsidian-auto-headings").length - 1;
		expect(occurrences).toBe(1);
		expect(ed.getValue()).toContain("## 章");
	});

	it("H16：frontmatter 未闭合（畸形）时保守跳过，只清除不改属性", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(
			["---", "tags: [a]", `## ${WORD_JOINER}1 ${WORD_JOINER}章`].join("\n"),
		);
		p.runClearNumbering(ed, fileInfo("a.md"));
		expect(ed.getValue()).toBe(["---", "tags: [a]", "## 章"].join("\n"));
	});

	it("I8：fm:false 的文件改标题后，内链同步**仍然**进行（1.0.15 放宽）", async () => {
		const { p, vaultFiles } = makePlugin({
			autoNumber: true,
			updateBacklinks: true,
			vaultFiles: { "b.md": "见 [[a#旧标题]]" },
		});
		const ed = new FakeEditor(
			["---", "obsidian-auto-headings: false", "---", "## 旧标题"].join("\n"),
		);
		// 先播种快照基线，再模拟用户改标题文本。
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);
		await flushPromises();
		ed.setValue(["---", "obsidian-auto-headings: false", "---", "## 新标题"].join("\n"));
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);
		await flushPromises();

		expect(vaultFiles.get("b.md")).toBe("见 [[a#新标题]]");
		// 同时确认「不自动编号」这一半仍然成立：正文没有被写入编号。
		expect(ed.getValue()).toContain("## 新标题");
		expect(ed.getValue()).not.toContain(WORD_JOINER);
	});
});

describe("光标所在行行尾空白保护（1.0.23 换掉整行冻结，testplan J11）", () => {
	it("J11：光标停在刚敲了行尾空格的标题行上 → 空格保住，但编号照常写入", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(["## 章一 ", "## 章二"].join("\n"));
		ed.setCursor(0, 5);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		const lines = ed.getValue().split("\n");
		// 行尾空格没被吞（J11 的原始诉求），编号也不再被一起冻掉（J19 的诉求）。
		expect(lines[0]).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}章一 `);
		expect(lines[1]).toBe(`## ${WORD_JOINER}2 ${WORD_JOINER}章二`); // 其余行照常。
	});

	it("J11：光标移开后那一轮把行尾空格按既有归一化规则清掉", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(["## 章一 ", "## 章二"].join("\n"));
		ed.setCursor(0, 5);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		ed.setCursor(1, 0);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);
		expect(ed.getValue().split("\n")[0]).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}章一`);
	});

	it("J11：光标停着不动连跑两轮，第二轮无改动可写（补回空白后与落盘内容逐字节相同）", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(["## 章一 ", "## 章二"].join("\n"));
		ed.setCursor(0, 5);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);
		const afterFirst = ed.getValue();
		const txnAfterFirst = ed.txnCount;

		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);
		expect(ed.getValue()).toBe(afterFirst);
		expect(ed.txnCount).toBe(txnAfterFirst); // 不发空事务，不刷撤销历史。
	});

	it("J11：手动「立即重新编号」不受保护，行尾空白照常归一化", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(["## 章一 ", "## 章二"].join("\n"));
		ed.setCursor(0, 5);
		p.runImmediateRenumber(ed, fileInfo("a.md"));
		expect(ed.getValue().split("\n")[0]).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}章一`);
	});

	it("J11：快照按**实际落盘内容**记录——补回的行尾空白不产生幻影改名", async () => {
		const { p, vaultFiles } = makePlugin({
			autoNumber: true,
			updateBacklinks: true,
			vaultFiles: { "b.md": "见 [[a#章一]]" },
		});
		const ed = new FakeEditor(["## 章一 ", "## 章二"].join("\n"));
		ed.setCursor(0, 5);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);
		await flushPromises();
		// 标题文本真的变了（加了编号）⇒ 链接跟着改到带编号的锚点，这是正确的同步。
		expect(vaultFiles.get("b.md")).toBe(`见 [[a#${WORD_JOINER}1 ${WORD_JOINER}章一]]`);

		// 光标移开、行尾空白被清掉的那一轮：标题文本（去尾空白后）没变 ⇒ 不该再改一次链接。
		ed.setCursor(1, 0);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe(`见 [[a#${WORD_JOINER}1 ${WORD_JOINER}章一]]`);
	});
});

describe("新敲出的标题当轮即编号（1.0.23 真机反馈，testplan J19）", () => {
	it("J19：在空行上新敲一个标题、光标停在行尾 → 本轮就编号，不必再按 Enter", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(["## 章一", ""].join("\n"));
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500); // 建立快照基线（此时只有一个标题）。

		// 用户在第 1 行敲出一个**新**标题，光标停在行尾——正是真机复现的操作。
		const typed = "## 新标题";
		ed.setValue([ed.getValue().split("\n")[0], typed].join("\n"));
		ed.setCursor(1, typed.length);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		// 新增标题会让标题数量相对快照变化——曾经的层级判据在这里走保守分支、整行冻结，
		// 于是「不按 Enter 就不编号」。现在不再依赖任何快照推断，本轮直接写入。
		expect(ed.getValue().split("\n")[1]).toBe(`## ${WORD_JOINER}2 ${WORD_JOINER}新标题`);
	});

	it("J19：新敲的标题末尾带空格 → 编号照写，空格同样保住", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(["## 章一", ""].join("\n"));
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		const typed = "## 新标题 ";
		ed.setValue([ed.getValue().split("\n")[0], typed].join("\n"));
		ed.setCursor(1, typed.length);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		expect(ed.getValue().split("\n")[1]).toBe(`## ${WORD_JOINER}2 ${WORD_JOINER}新标题 `);
	});

	it("J19：写回只覆盖真正变化的那一段，不整行替换（光标不被甩走）", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor("## 章一");
		ed.setCursor(0, 5);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		// 前缀插在行首（`## ` 之后），变更范围不该延伸到用户光标所在的行尾。
		const change = ed.lastChanges[0];
		expect(change.from.ch).toBe(3);
		expect(change.to?.ch).toBe(3); // 纯插入：起止相同，一个字符都没被替换掉。
		expect(change.text).toBe(`${WORD_JOINER}1 ${WORD_JOINER}`);
	});
});

describe("J36：同一笔记分屏自动编号（#12）", () => {
	it.each(["前台先触发", "后台先触发"])("%s：只在活动编辑器写回，光标跟到编号后", (order) => {
		const { p, setActiveView } = makePlugin();
		const content = "## 章\n### 节\n#### ";
		const editing = new FakeEditor(content);
		editing.setCursor(2, 5);
		const mirror = new FakeEditor(content);
		mirror.setCursor(0, 0);
		setActiveView({ editor: editing, file: { path: "a.md" } });
		const events = order === "前台先触发" ? [editing, mirror] : [mirror, editing];
		for (const ed of events) p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);

		expect(mirror.txnCount).toBe(0);
		expect(editing.txnCount).toBe(1);
		expect(editing.getLine(2)).toBe(`#### ${WORD_JOINER}1.1.1 ${WORD_JOINER}`);
		expect(editing.getCursor()).toEqual({ line: 2, ch: editing.getLine(2).length });
	});

	it("防抖期间切换同一笔记的分屏：在到期时的活动编辑器保护光标", () => {
		const { p, setActiveView } = makePlugin();
		const a = new FakeEditor("## ");
		const b = new FakeEditor("## ");
		b.setCursor(0, 3);
		setActiveView({ editor: a, file: { path: "a.md" } });
		p.scheduleRenumber(a, fileInfo("a.md"));
		setActiveView({ editor: b, file: { path: "a.md" } });
		vi.advanceTimersByTime(300);
		expect(a.txnCount).toBe(0);
		expect(b.txnCount).toBe(1);
		expect(b.getCursor().ch).toBe(b.getLine(0).length);
	});

	it.each([
		["b.md", "## 章"],
		["a.md", "## 不同的缓冲区"],
	])("不向另一文件或尚未同步的活动编辑器写回（%s，%s）", (path, content) => {
		const { p, setActiveView } = makePlugin();
		const original = new FakeEditor("## 章");
		const active = new FakeEditor(content);
		setActiveView({ editor: active, file: { path } });
		p.scheduleRenumber(original, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(original.txnCount).toBe(1);
		expect(active.txnCount).toBe(0);
	});

	it("活动分屏为阅读模式：不把写回转移到隐藏的编辑器", () => {
		const { p, setActiveView } = makePlugin();
		const original = new FakeEditor("## 章");
		const reading = new FakeEditor("## 章");
		const preview = { editor: reading, file: { path: "a.md" }, getMode: () => "preview" };
		setActiveView(preview);
		p.scheduleRenumber(original, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(original.txnCount).toBe(1);
		expect(reading.txnCount).toBe(0);
	});

	it("输入法组合中触发事件的分屏切换了文件：不顺延到新文件", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor("## 章");
		const info = fileInfo("a.md");
		p.scheduleRenumber(ed, info);
		p.imeComposing = true;
		info.file = { path: "b.md" };
		ed.setValue("## 乙");
		vi.advanceTimersByTime(300);
		p.imeComposing = false;
		vi.advanceTimersByTime(300);
		expect(ed.txnCount).toBe(0);
	});
});

describe("空标题行编号写入的光标与行尾空白（2026-08-10 用户实机反馈，testplan J21）", () => {
	it("J21：快捷键把空行转成标题（`## `，光标停在行尾）→ 编号后行尾不再多出一个空格", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor("## ");
		ed.setCursor(0, 3);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		// 只有一个间隔符空格（紧跟在收尾哨兵之前），不是「preserveCursorLineTrailingSpace」
		// 把旧的那个 `## ` 里的空格重复补了一份。
		expect(ed.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}`);
	});

	it("J21：同一轮把光标显式钉在编号之后（标题正文起始处），不再卡在数字前面", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor("## ");
		ed.setCursor(0, 3);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		const finalLine = ed.getValue();
		expect(ed.lastSelection).toEqual({ from: { line: 0, ch: finalLine.length } });
		expect(ed.getCursor()).toEqual({ line: 0, ch: finalLine.length });
	});

	it("J21：已有标题正文的行不受影响——不显式覆盖光标，交给编辑器按插入点自然映射", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(["## 章一", ""].join("\n"));
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		const typed = "## 新标题";
		ed.setValue([ed.getValue().split("\n")[0], typed].join("\n"));
		ed.setCursor(1, typed.length);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		expect(ed.lastSelection).toBeUndefined();
	});
});

describe("编号恰好插在光标处时光标落在编号之后（2026-10-18 用户实测，testplan J22）", () => {
	it("J22：快捷键把一行文字变成标题、光标在正文开头 → 光标挪到编号之后", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor("## 章一");
		ed.setCursor(0, 3); // 「## 」之后、「章一」之前
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		const prefix = `${WORD_JOINER}1 ${WORD_JOINER}`;
		expect(ed.getValue()).toBe(`## ${prefix}章一`);
		expect(ed.lastSelection).toEqual({ from: { line: 0, ch: 3 + prefix.length } });
	});

	it("J22：光标在正文末尾时不覆盖（插入点在光标之前，CM6 的默认映射本就正确）", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor("## 章一");
		ed.setCursor(0, 5);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		expect(ed.lastSelection).toBeUndefined();
	});
});

describe("光标所在行保护精确化（2026-08-09 用户体验反馈，testplan J16）", () => {
	it("J16：光标所在行标题层级变化时立即生效，不必等光标移开", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(["## 章一", "## 章二"].join("\n"));
		// 先在光标不在该行时跑一轮，建立快照基线（「章一」在 H2 层级已编号）。
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);
		const numbered = ed.getValue().split("\n");

		// 模拟用户把「章一」从 H2 升级为 H3（多敲一个 #），光标仍停在该行。
		const staleLine0 = `#${numbered[0]}`;
		ed.setValue([staleLine0, numbered[1]].join("\n"));
		ed.setCursor(0, 4);

		// 用另一份相同内容的编辑器跑「立即重新编号」（不受任何保护）取期望的 ground truth——
		// 必须用**不同的路径**：同一个插件实例的 headingSnapshots 按路径存储，用 "a.md" 会把
		// 刚建立的基线快照覆盖成这次 ground truth 的结果，污染下面真正要测的那次自动路径判断。
		const expectedEd = new FakeEditor(ed.getValue());
		p.runImmediateRenumber(expectedEd, fileInfo("ground-truth.md"));

		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		// 层级相对基线已变 ⇒ 不再整行冻结：自动路径本轮应与「立即重新编号」结果一致。
		expect(ed.getValue()).toBe(expectedEd.getValue());
		expect(ed.getValue().split("\n")[0]).not.toBe(staleLine0);
		expect(ed.getValue().split("\n")[0].startsWith("### ")).toBe(true);
	});

	it("J16：已编号标题仅追加行尾空格（层级未变）时仍受保护，不吞空格", () => {
		const { p } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(["## 章一", "## 章二"].join("\n"));
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500); // 建立快照基线。
		const numbered = ed.getValue().split("\n");

		// 章一标题末尾追加一个空格，准备继续输入；层级不变，仍是 H2。
		ed.setValue([`${numbered[0]} `, numbered[1]].join("\n"));
		ed.setCursor(0, numbered[0].length + 1);
		p.scheduleRenumber(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(500);

		expect(ed.getValue().split("\n")[0]).toBe(`${numbered[0]} `); // 行尾空格原样保留，未被吃掉。
	});
});

describe("M13：标题索引增量更新（scheduleHeadingIndexUpdate，与 J1-J3 的 scheduleRenumber 用例对称）", () => {
	it("编辑内容含新标题：防抖到期后收录进索引（Q19 逻辑面）", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor("# 文档\n## 交叉矩阵");
		p.scheduleHeadingIndexUpdate(ed, fileInfo("a.md"));
		expect(p.headingIndex.size).toBe(0); // 防抖窗口内尚未收录
		vi.advanceTimersByTime(300);
		expect(p.headingIndex.size).toBe(2);
		expect(p.headingIndex.hasAnyPrefixMatch("交叉")).toBe(true);
		expect(p.headingIndex.queryPrefix("交叉", 10)[0]?.displayText).toBe("交叉矩阵");
	});

	it("防抖窗口内再次编辑：重置计时器，不提前收录（Q19 逻辑面）", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor("## a");
		p.scheduleHeadingIndexUpdate(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(200);
		ed.setValue("## a\n## b");
		p.scheduleHeadingIndexUpdate(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(200);
		expect(p.headingIndex.hasAnyPrefixMatch("b")).toBe(false); // 距上次编辑仅 200ms
		vi.advanceTimersByTime(100);
		expect(p.headingIndex.hasAnyPrefixMatch("b")).toBe(true);
	});

	it("已编号标题剥前缀后作为原文收录（Q2 逻辑面）", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor(`## ${WORD_JOINER}1.1 ${WORD_JOINER}交叉矩阵`);
		p.scheduleHeadingIndexUpdate(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(p.headingIndex.queryPrefix("交叉", 10)[0]?.displayText).toBe("交叉矩阵");
	});

	it("开关关闭：不安排任何索引更新（Q1 逻辑面：关闭即零成本）", () => {
		const { p } = makePlugin();
		p.settings.headingLinkSuggestEnabled = false;
		const ed = new FakeEditor("## 交叉矩阵");
		p.scheduleHeadingIndexUpdate(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(1000);
		expect(p.headingIndex.size).toBe(0);
	});

	it("叶子在防抖窗口内切到别的文件：本轮作废（与 J15 同款保护）", () => {
		const { p } = makePlugin();
		const ed = new FakeEditor("## 甲");
		const info = { file: { path: "a.md" } };
		p.scheduleHeadingIndexUpdate(ed, info);
		vi.advanceTimersByTime(200);
		info.file = { path: "b.md" }; // 同一 Editor 实例被复用来显示新文件
		vi.advanceTimersByTime(200);
		expect(p.headingIndex.size).toBe(0); // 本轮整个作废，不拿新文件内容去索引
	});
});

describe("M13：setHeadingLinkSuggestEnabled 运行期切换", () => {
	it("关闭时立即清空已构建的索引（Q1 逻辑面）", async () => {
		const { p } = makePlugin();
		const ed = new FakeEditor("## 交叉矩阵");
		p.scheduleHeadingIndexUpdate(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		expect(p.headingIndex.size).toBe(1);
		await p.setHeadingLinkSuggestEnabled(false);
		expect(p.headingIndex.size).toBe(0);
		expect(p.headingIndex.hasAnyPrefixMatch("交叉")).toBe(false);
	});

	it("开启且索引为空：立即补建索引，无需重载插件（Q17 逻辑面）", async () => {
		const { p } = makePlugin({
			vaultFiles: { "a.md": "# 甲\n## 交叉矩阵", "b.md": "## 乙" },
		});
		p.settings.headingLinkSuggestEnabled = false;
		p.headingIndex.clear();
		await p.setHeadingLinkSuggestEnabled(true);
		await flushPromises(); // buildInitialHeadingIndex 是 fire-and-forget 的异步链
		expect(p.headingIndex.size).toBe(3);
		expect(p.headingIndex.hasAnyPrefixMatch("交叉")).toBe(true);
	});

	it("索引超上限：弹一次性截断 Notice，已索引部分可用（Q16 逻辑面）", async () => {
		const { p } = makePlugin({
			vaultFiles: { "a.md": "## 甲\n## 乙\n## 丙", "b.md": "## 丁" },
		});
		p.headingIndex = new HeadingIndex(3); // 调小上限模拟超大 vault
		await p.setHeadingLinkSuggestEnabled(true);
		await flushPromises();
		expect(p.headingIndex.size).toBe(3);
		expect(p.headingIndex.isTruncated).toBe(true);
		expect(Notice.messages.some((m) => m.includes("未完整构建"))).toBe(true);
		expect(p.headingIndex.hasAnyPrefixMatch("丁")).toBe(false); // 超限文件未收录
		expect(p.headingIndex.hasAnyPrefixMatch("甲")).toBe(true); // 已索引部分正常可用
	});
});

describe("M13：VC 词典写盘（节流 / 去重 / 截断，Q11/Q20 逻辑面）", () => {
	it("manual 模式下索引更新后按 3000ms 节流写盘，词典为 VC words 格式（Q11 逻辑面）", async () => {
		const { p, adapterFiles } = makePlugin();
		p.settings.vcIntegrationMode = "manual";
		const ed = new FakeEditor("## 交叉矩阵");
		p.scheduleHeadingIndexUpdate(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300); // 索引防抖到期
		expect(adapterFiles.size).toBe(0); // 词典节流尚未到期
		vi.advanceTimersByTime(3000);
		const raw = adapterFiles.get("plugins/auto-headings/vc-heading-dictionary.json");
		expect(raw).toBeDefined();
		const parsed = JSON.parse(raw ?? "{}") as {
			words?: Array<{ value: string; displayed: string; description: string }>;
		};
		// 顶层 words 数组（VC 当前版本要求的 JsonDictionary 形状，裸数组会加载失败）；
		// description = 来源路径，VC 渲染为条目第二行小字（1.0.32）。
		expect(parsed.words?.[0]).toEqual({
			value: "[[a#交叉矩阵|交叉矩阵]]",
			displayed: "交叉矩阵",
			description: "a.md",
		});
	});

	it("内容未变不重写盘（去重：标题无变化时 iCloud/同步零流量）", async () => {
		const { p, adapterWrite } = makePlugin();
		p.settings.vcIntegrationMode = "manual";
		const ed = new FakeEditor("## 交叉矩阵");
		p.scheduleHeadingIndexUpdate(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		vi.advanceTimersByTime(3000);
		expect(adapterWrite).toHaveBeenCalledTimes(1);
		// 同一内容再次编辑（相同内容也触发 editor-change）：词典内容未变，不写盘。
		p.scheduleHeadingIndexUpdate(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		vi.advanceTimersByTime(3000);
		expect(adapterWrite).toHaveBeenCalledTimes(1);
	});

	it("内容变化后重新写盘", async () => {
		const { p, adapterWrite } = makePlugin();
		p.settings.vcIntegrationMode = "manual";
		const ed = new FakeEditor("## 交叉矩阵");
		p.scheduleHeadingIndexUpdate(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		vi.advanceTimersByTime(3000);
		ed.setValue("## 交叉矩阵\n## 新标题");
		p.scheduleHeadingIndexUpdate(ed, fileInfo("a.md"));
		vi.advanceTimersByTime(300);
		vi.advanceTimersByTime(3000);
		expect(adapterWrite).toHaveBeenCalledTimes(2);
	});

	it("词典条数超上限（20,000）：截断写盘并弹一次性 Notice（Q20 逻辑面）", async () => {
		// 单文件标题有 500 条上限，用 41 个文件 × 500 条 = 20,500 条跨过词典上限。
		const vaultFiles: Record<string, string> = {};
		for (let f = 0; f < 41; f++) {
			const lines: string[] = [];
			for (let i = 0; i < 500; i++) {
				lines.push(`## 文件${f}标题${i}`);
			}
			vaultFiles[`f${f}.md`] = lines.join("\n");
		}
		const { p, adapterFiles } = makePlugin({ vaultFiles });
		p.headingIndex = new HeadingIndex(50001); // 索引不截断，只触发词典层截断
		await p.setHeadingLinkSuggestEnabled(true); // 触发 buildInitialHeadingIndex
		// 41 个文件的串行 cachedRead 链需要更多微任务让出（flushPromises 的 10 次不够）。
		for (let i = 0; i < 200; i++) {
			await Promise.resolve();
		}
		await p.enableVcManualIntegration();
		await flushPromises();
		const raw = adapterFiles.get("plugins/auto-headings/vc-heading-dictionary.json");
		expect(raw).toBeDefined();
		const parsed = JSON.parse(raw ?? "{}") as { words?: unknown[] };
		expect(parsed.words).toHaveLength(20000);
		expect(Notice.messages.some((m) => m.includes("词典已截断"))).toBe(true);
	});

	it("auto 模式启动同步：重写词典 + 调用 VC reload（升级场景，Q21 逻辑面）", async () => {
		const { p, adapterFiles } = makePlugin({ vaultFiles: { "a.md": "## 交叉矩阵" } });
		p.settings.vcIntegrationMode = "auto";
		const executeCommandById = vi.fn(() => true);
		(
			p as unknown as { app: { commands?: { executeCommandById: () => boolean } } }
		).app.commands = {
			executeCommandById,
		};
		await p.setHeadingLinkSuggestEnabled(true); // 构建索引
		for (let i = 0; i < 100; i++) {
			await Promise.resolve();
		}
		await (
			p as unknown as { syncVcDictionaryAfterStartup(): Promise<void> }
		).syncVcDictionaryAfterStartup();
		expect(adapterFiles.has("plugins/auto-headings/vc-heading-dictionary.json")).toBe(true);
		expect(executeCommandById).toHaveBeenCalledWith(
			"various-complements:reload-custom-dictionaries",
		);
	});

	it("启动同步：reload 命令不可用时按 2s 间隔重试 5 次后静默放弃（不抛错）", async () => {
		const { p } = makePlugin({ vaultFiles: { "a.md": "## 交叉矩阵" } });
		p.settings.vcIntegrationMode = "auto";
		const executeCommandById = vi.fn(() => false);
		(
			p as unknown as { app: { commands?: { executeCommandById: () => boolean } } }
		).app.commands = {
			executeCommandById,
		};
		await p.setHeadingLinkSuggestEnabled(true);
		for (let i = 0; i < 100; i++) {
			await Promise.resolve();
		}
		const promise = (
			p as unknown as { syncVcDictionaryAfterStartup(): Promise<void> }
		).syncVcDictionaryAfterStartup();
		// advanceTimersByTimeAsync 推进时间的同时冲刷微任务：不必手数「每个 timer 之后要几轮微任务」
		// （写词典后多了一步同步 VC 内存的异步调用，手数的轮数就不够了）。
		for (let i = 0; i < 6; i++) {
			await vi.advanceTimersByTimeAsync(2000);
		}
		await promise;
		expect(executeCommandById).toHaveBeenCalledTimes(5);
	});
});

describe("M14：仅显示文件永不写编号（spec §3.22，testplan V8 / V10 / V12 / V21 / V22）", () => {
	/** 根规则写入 + `v/` 文件夹仅显示。 */
	const mixedRules = (): PathRule[] => [
		{ pattern: "/", template: "默认" },
		{ pattern: "v/", template: "默认", mode: "virtual" },
	];
	type VirtualInternals = {
		virtualNumberingFor(path: string, content: string): Array<{ label: string | null }> | null;
		numberingModeFor(path: string): "write" | "virtual" | null;
		settings: { retired?: boolean };
	};

	it("V8：自动路径（防抖）不写仅显示文件；同库的写入文件照常编号", () => {
		const { p } = makePlugin({ pathRules: mixedRules() });
		const edV = new FakeEditor("## 甲\n### 乙");
		const edW = new FakeEditor("## 甲");
		p.scheduleRenumber(edV, fileInfo("v/x.md"));
		p.scheduleRenumber(edW, fileInfo("w.md"));
		vi.advanceTimersByTime(300);
		expect(edV.txnCount).toBe(0);
		expect(edV.getValue()).toBe("## 甲\n### 乙");
		expect(edW.getValue()).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}甲`);
	});

	it("V8：打开即编号、改模板即时重排都跳过仅显示文件", async () => {
		const { p, setActiveView } = makePlugin({ pathRules: mixedRules() });
		const ed = new FakeEditor("## 章");
		setActiveView({ editor: ed, file: { path: "v/x.md" } });
		p.renumberOnOpen({ path: "v/x.md" });
		await flushPromises();
		p.renumberActiveFile();
		expect(ed.txnCount).toBe(0);
		expect(ed.getValue()).toBe("## 章");
	});

	it("V21：仅显示文件里手动改被引用的标题，其他笔记里的链接照样跟随", async () => {
		const { p, vaultFiles } = makePlugin({
			pathRules: mixedRules(),
			updateBacklinks: true,
			vaultFiles: { "b.md": "见 [[x#甲]]。" },
		});
		const ed = new FakeEditor("## 甲");
		p.scheduleRenumber(ed, fileInfo("v/x.md")); // 播种快照基线。
		vi.advanceTimersByTime(300);
		await flushPromises();

		ed.setValue("## 甲改");
		p.scheduleRenumber(ed, fileInfo("v/x.md"));
		vi.advanceTimersByTime(300);
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe("见 [[x#甲改]]。");
		expect(ed.getValue()).toBe("## 甲改"); // 一个编号也没写。
	});

	it("V22：对仅显示文件执行「立即重新编号」只给说明，不写文件", () => {
		const { p } = makePlugin({ pathRules: mixedRules() });
		const ed = new FakeEditor("## 章");
		p.runImmediateRenumber(ed, fileInfo("v/x.md"));
		expect(ed.txnCount).toBe(0);
		expect(Notice.messages).toContain(
			"当前文件为「仅显示」模式：编号只在 Obsidian 里显示，不写入文件",
		);
	});

	it("批量重编号跳过被仅显示规则覆盖的文件", async () => {
		const rules = mixedRules();
		const { p, vaultFiles } = makePlugin({
			pathRules: rules,
			vaultFiles: { "a.md": "## 甲", "v/x.md": "## 乙" },
		});
		await p.batchRenumberRule(rules[0]);
		expect(vaultFiles.get("a.md")).toBe(`## ${WORD_JOINER}1 ${WORD_JOINER}甲`);
		expect(vaultFiles.get("v/x.md")).toBe("## 乙");
		expect(Notice.messages).toContain("批量重编号完成：改写 1 个，无变化 0 个，跳过 1 个");
	});

	it("「清除当前文件编号」用在仅显示文件上：清掉残留但不写 fm:false（否则会关掉虚拟显示）", () => {
		const { p } = makePlugin({ pathRules: mixedRules() });
		const ed = new FakeEditor(`## ${WORD_JOINER}1 ${WORD_JOINER}简介`);
		p.runClearNumbering(ed, fileInfo("v/x.md"));
		expect(ed.getValue()).toBe("## 简介");
	});

	it("virtualNumberingFor：仅显示文件给出编号，写入文件与不编号路径给 null", () => {
		const { p } = makePlugin({
			pathRules: [...mixedRules(), { pattern: "v/off/", template: NO_NUMBERING_TEMPLATE }],
		});
		const v = p as unknown as VirtualInternals;
		expect(v.virtualNumberingFor("v/x.md", "## 甲\n### 乙")?.map((l) => l.label)).toEqual([
			"1 ",
			"1.1 ",
		]);
		expect(v.virtualNumberingFor("w.md", "## 甲")).toBeNull();
		expect(v.virtualNumberingFor("v/off/y.md", "## 甲")).toBeNull();
		expect(v.numberingModeFor("v/off/y.md")).toBeNull();
	});

	it("V10：frontmatter false、全局关、清库中、retired 都不显示", () => {
		const { p } = makePlugin({ pathRules: mixedRules() });
		const v = p as unknown as VirtualInternals;
		const fmOff = ["---", "obsidian-auto-headings: false", "---", "## 甲"].join("\n");
		expect(v.virtualNumberingFor("v/x.md", fmOff)).toBeNull();

		p.settings.autoNumber = false;
		expect(v.virtualNumberingFor("v/x.md", "## 甲")).toBeNull();
		const fmOn = ["---", "obsidian-auto-headings: true", "---", "## 甲"].join("\n");
		expect(v.virtualNumberingFor("v/x.md", fmOn)).not.toBeNull(); // fm:true 压过全局关。
		p.settings.autoNumber = true;

		p.vaultClearInProgress = true;
		expect(v.virtualNumberingFor("v/x.md", "## 甲")).toBeNull();
		p.vaultClearInProgress = false;

		v.settings.retired = true;
		expect(v.virtualNumberingFor("v/x.md", "## 甲")).toBeNull();
	});

	it("V12：有外来编号（手写、无 WJ）的文件不显示，避免两套数字", () => {
		const { p } = makePlugin({ pathRules: mixedRules() });
		const v = p as unknown as VirtualInternals;
		expect(v.virtualNumberingFor("v/x.md", "## 1. 引言\n## 2. 方法")).toBeNull();
	});
});

describe("M14 周期 2：清除残留命令与刷新广播（testplan V14 / V25）", () => {
	const virtualRules = (): PathRule[] => [{ pattern: "/", template: "默认", mode: "virtual" }];

	it("V14：「清除本文件残留编号」只剥插件前缀，手写编号保留、不写 fm:false", () => {
		const { p } = makePlugin({ pathRules: virtualRules() });
		const ed = new FakeEditor(
			[`## ${WORD_JOINER}1 ${WORD_JOINER}概述`, "## 1.1 手写"].join("\n"),
		);
		(
			p as unknown as { runClearStaleNumbering(e: unknown, c: unknown): void }
		).runClearStaleNumbering(ed, fileInfo("a.md"));
		expect(ed.getValue()).toBe(["## 概述", "## 1.1 手写"].join("\n"));
		expect(Notice.messages).toContain("已清除本插件写入的旧编号，手写编号保持不动");
	});

	it("V14：没有残留时只提示，不发起事务", () => {
		const { p } = makePlugin({ pathRules: virtualRules() });
		const ed = new FakeEditor("## 1.1 手写");
		(
			p as unknown as { runClearStaleNumbering(e: unknown, c: unknown): void }
		).runClearStaleNumbering(ed, fileInfo("a.md"));
		expect(ed.txnCount).toBe(0);
		expect(Notice.messages).toContain("本文件没有本插件写入的旧编号");
	});

	it("V25：改模板 / 规则（renumberActiveFile）时向每个编辑器广播重算信号", () => {
		const { p, setLeaves } = makePlugin({ pathRules: virtualRules() });
		const dispatch = vi.fn();
		const ed = Object.assign(new FakeEditor("## 甲"), { cm: { dispatch } });
		setLeaves([{ editor: ed, file: { path: "a.md" } }]);
		p.renumberActiveFile();
		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(ed.getValue()).toBe("## 甲"); // 仅显示文件：只刷新显示，不写。
	});
});

describe("M14 周期 3：模式切换的规划与执行（testplan V15 / V16 / V18）", () => {
	type ModeInternals = {
		planModeTransition(
			before: PathRule[],
			after: PathRule[],
		): Promise<{ toVirtual: string[]; toNone: string[]; toWrite: string[] }>;
		applyModeTransition(
			plan: { toVirtual: string[]; toNone: string[]; toWrite: string[] },
			opts: { clear: boolean; write: boolean },
		): Promise<void>;
	};
	const W = WORD_JOINER;
	const before = (): PathRule[] => [
		{ pattern: "/", template: "默认" },
		{ pattern: "v/", template: "默认" },
		{ pattern: "v/keep/", template: "默认", mode: "write" },
	];

	it("V15：只列出真有插件编号的文件；清除只剥插件编号、手写编号保留、不写 fm:false", async () => {
		const rules = before();
		const { p, vaultFiles } = makePlugin({
			pathRules: rules,
			vaultFiles: {
				"v/x.md": `## ${W}1 ${W}概述\n## 2.1 手写`,
				"v/plain.md": "## 没有编号",
				"v/keep/y.md": `## ${W}1 ${W}保留`,
				"a.md": `## ${W}1 ${W}根`,
			},
		});
		const m = p as unknown as ModeInternals;
		const after = rules.map((r) => ({ ...r }));
		after[1].mode = "virtual";
		const plan = await m.planModeTransition(rules, after);
		expect(plan).toEqual({ toVirtual: ["v/x.md"], toNone: [], toWrite: [] });

		p.settings.pathRules = after;
		await m.applyModeTransition(plan, { clear: true, write: false });
		expect(vaultFiles.get("v/x.md")).toBe("## 概述\n## 2.1 手写");
		expect(vaultFiles.get("v/keep/y.md")).toBe(`## ${W}1 ${W}保留`); // 更具体的写入规则不受影响
		expect(vaultFiles.get("a.md")).toBe(`## ${W}1 ${W}根`);
		expect(Notice.messages).toContain("已清除 1 个文件中本插件写入的编号");
	});

	it("V16：清除改了标题文本，其他笔记里的链接跟着更新", async () => {
		const rules = before();
		const { p, vaultFiles } = makePlugin({
			pathRules: rules,
			updateBacklinks: true,
			vaultFiles: { "v/x.md": `## ${W}1 ${W}概述`, "b.md": "跳到 [[x#1 概述]]。" },
		});
		const m = p as unknown as ModeInternals;
		const after = rules.map((r) => ({ ...r }));
		after[1].mode = "virtual";
		const plan = await m.planModeTransition(rules, after);
		p.settings.pathRules = after;
		await m.applyModeTransition(plan, { clear: true, write: false });
		await flushPromises();
		expect(vaultFiles.get("b.md")).toBe("跳到 [[x#概述]]。");
	});

	it("不勾清除：文件原样保留（仅显示时按残留处理）", async () => {
		const rules = before();
		const { p, vaultFiles } = makePlugin({
			pathRules: rules,
			vaultFiles: { "v/x.md": `## ${W}1 ${W}概述` },
		});
		const m = p as unknown as ModeInternals;
		const after = rules.map((r) => ({ ...r }));
		after[1].mode = "virtual";
		const plan = await m.planModeTransition(rules, after);
		p.settings.pathRules = after;
		await m.applyModeTransition(plan, { clear: false, write: false });
		expect(vaultFiles.get("v/x.md")).toBe(`## ${W}1 ${W}概述`);
	});

	it("V18：仅显示 → 写入并勾选立即写入：这些文件马上编号", async () => {
		const rules: PathRule[] = [
			{ pattern: "/", template: "默认" },
			{ pattern: "v/", template: "默认", mode: "virtual" },
		];
		const { p, vaultFiles } = makePlugin({
			pathRules: rules,
			vaultFiles: { "v/x.md": "## 概述", "a.md": "## 根" },
		});
		const m = p as unknown as ModeInternals;
		const after = rules.map((r) => ({ ...r }));
		after[1].mode = "write";
		const plan = await m.planModeTransition(rules, after);
		expect(plan.toWrite).toEqual(["v/x.md"]);
		p.settings.pathRules = after;
		await m.applyModeTransition(plan, { clear: false, write: true });
		expect(vaultFiles.get("v/x.md")).toBe(`## ${W}1 ${W}概述`);
		expect(vaultFiles.get("a.md")).toBe("## 根"); // 不在切换范围内的文件不动
	});
});

describe("M14 真机回归：手写编号、清理与空清除（testplan V12 / V37 / V38）", () => {
	const virtualRules = (): PathRule[] => [{ pattern: "/", template: "默认", mode: "virtual" }];
	type Internals = {
		virtualNumberingFor(path: string, content: string): Array<{ label: string | null }> | null;
		applyForeignCleanupSelection(
			editor: unknown,
			ctx: unknown,
			path: string,
			keepLines: ReadonlySet<number>,
		): void;
		applyModeTransition(
			plan: { toVirtual: string[]; toNone: string[]; toWrite: string[] },
			opts: { clear: boolean; write: boolean },
		): Promise<void>;
	};

	it("V12：个别以数字开头的标题不再让整篇失去编号", () => {
		const { p } = makePlugin({ pathRules: virtualRules() });
		const v = p as unknown as Internals;
		expect(
			v.virtualNumberingFor("a.md", "## 概述\n## 2024 总结\n## 展望")?.map((l) => l.label),
		).toEqual(["1 ", "2 ", "3 "]);
	});

	it("V37：仅显示文件里清理手写编号，只剥手写编号、不写入插件编号", () => {
		const { p } = makePlugin({ pathRules: virtualRules() });
		const ed = new FakeEditor("## 1. 引言\n## 2. 方法");
		(p as unknown as Internals).applyForeignCleanupSelection(
			ed,
			fileInfo("a.md"),
			"a.md",
			new Set(),
		);
		expect(ed.getValue()).toBe("## 引言\n## 方法");
		expect(ed.getValue()).not.toContain(WORD_JOINER);
	});

	it("V38：只有「仅显示 → 写入」时不跑清除，也不弹「已清除 0 个文件」", async () => {
		const { p } = makePlugin({ pathRules: virtualRules() });
		await (p as unknown as Internals).applyModeTransition(
			{ toVirtual: [], toNone: [], toWrite: [] },
			{ clear: true, write: false },
		);
		expect(Notice.messages.some((m) => m.startsWith("已清除"))).toBe(false);
	});
});

describe("复制编号大纲 / 复制当前小节链接（R 组，spec.md §A.11）", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	/** 从已注册命令里取出指定 id，找不到直接让测试失败（避免静默 undefined 访问）。 */
	function findCommand(p: PluginInternals, id: string): MockCommand {
		const cmd = p.commands.find((c) => c.id === id);
		if (!cmd) {
			throw new Error(`未找到命令：${id}`);
		}
		return cmd;
	}

	/** 桩掉 navigator.clipboard.writeText（node 测试环境本无 navigator），返回其 spy。 */
	function stubClipboard(): ReturnType<typeof vi.fn> {
		const writeText = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		return writeText;
	}

	it("两条命令已注册", () => {
		const { p } = makePlugin();
		p.registerCopyCommands();
		expect(p.commands.map((c) => c.id)).toEqual(
			expect.arrayContaining(["copy-numbered-outline", "copy-section-link"]),
		);
	});

	it("复制编号大纲：没有活动 Markdown 文件时命令不可用（阅读视图同理，取决于 activeMarkdownContext）", () => {
		const { p } = makePlugin();
		p.registerCopyCommands();
		expect(findCommand(p, "copy-numbered-outline").checkCallback!(true)).toBe(false);
	});

	it("复制编号大纲：写入模式文件取标题所见文本，按层级缩进", async () => {
		const writeText = stubClipboard();
		const { p, setActiveView } = makePlugin();
		p.registerCopyCommands();
		const ed = new FakeEditor("## 甲\n### 乙");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		const cmd = findCommand(p, "copy-numbered-outline");
		expect(cmd.checkCallback!(true)).toBe(true); // 有活动文件 → 命令可用（checking 不执行动作）。
		cmd.checkCallback!(false);
		await flushPromises();
		expect(writeText).toHaveBeenCalledWith("甲\n  乙");
		expect(Notice.messages.at(-1)).toBe("已复制编号大纲（2 个标题）");
	});

	it("复制编号大纲：仅显示文件走虚拟编号，与编辑器所见一致，且文件字节不变", async () => {
		const writeText = stubClipboard();
		const { p, setActiveView } = makePlugin({
			pathRules: [{ pattern: "/", template: "默认", mode: "virtual" }],
		});
		p.registerCopyCommands();
		const ed = new FakeEditor("## 甲\n### 乙");
		setActiveView({ editor: ed, file: { path: "v.md" } });
		findCommand(p, "copy-numbered-outline").checkCallback!(false);
		await flushPromises();
		expect(writeText).toHaveBeenCalledWith("1 甲\n  1.1 乙");
		expect(ed.getValue()).toBe("## 甲\n### 乙");
	});

	it("复制编号大纲：没有标题时只提示、不写剪贴板", async () => {
		const writeText = stubClipboard();
		const { p, setActiveView } = makePlugin();
		p.registerCopyCommands();
		const ed = new FakeEditor("只有正文，没有标题。");
		setActiveView({ editor: ed, file: { path: "a.md" } });
		findCommand(p, "copy-numbered-outline").checkCallback!(false);
		await flushPromises();
		expect(writeText).not.toHaveBeenCalled();
		expect(Notice.messages.at(-1)).toBe("当前文件没有标题");
	});

	it("复制当前小节链接：调用 generateMarkdownLink 且参数正确（锚点/别名见 copycommands.test.ts）", async () => {
		const writeText = stubClipboard();
		const { p, generateMarkdownLink } = makePlugin();
		p.registerCopyCommands();
		const ed = new FakeEditor("## 甲\n正文");
		ed.setCursor(1);
		const cmd = findCommand(p, "copy-section-link");
		expect(cmd.editorCheckCallback!(true, ed, fileInfo("a.md"))).toBe(true);
		cmd.editorCheckCallback!(false, ed, fileInfo("a.md"));
		await flushPromises();
		expect(generateMarkdownLink).toHaveBeenCalledWith(
			expect.objectContaining({ path: "a.md" }),
			"",
			"#甲",
			"甲",
		);
		expect(writeText).toHaveBeenCalledWith("[[a.md#甲|甲]]");
		expect(Notice.messages.at(-1)).toBe("已复制链接：甲");
	});

	it("复制当前小节链接：光标在第一个标题之前时命令不可用（R5）", () => {
		const { p } = makePlugin();
		p.registerCopyCommands();
		const ed = new FakeEditor("正文\n## 甲");
		ed.setCursor(0);
		const cmd = findCommand(p, "copy-section-link");
		expect(cmd.editorCheckCallback!(true, ed, fileInfo("a.md"))).toBe(false);
	});

	it("复制当前小节链接：文件没有标题时命令不可用（R5）", () => {
		const { p } = makePlugin();
		p.registerCopyCommands();
		const ed = new FakeEditor("只有正文，没有标题。");
		ed.setCursor(0);
		const cmd = findCommand(p, "copy-section-link");
		expect(cmd.editorCheckCallback!(true, ed, fileInfo("a.md"))).toBe(false);
	});
});

describe("编号维护 TAB「清理非本插件编号」先弹预览（1.2.2，testplan L12）", () => {
	type CleanupModal = {
		computePreview: (
			keepLines: ReadonlySet<number>,
		) => { lineIndex: number; before: string; after: string }[];
		onConfirm: (keepLines: ReadonlySet<number>) => void;
	};

	it("打开与迁移守卫同一个确认框，确认前不改笔记；确认后剥编号并套模板", () => {
		const { p, setActiveView } = makePlugin();
		const ed = new FakeEditor("## 1 红米\n### 1.1 工艺");
		setActiveView({ editor: ed, file: { path: "a.md" } });

		p.reviewActiveFileForeignNumbering();
		expect(Modal.instances).toHaveLength(1);
		expect(ed.getValue()).toBe("## 1 红米\n### 1.1 工艺");

		const modal = Modal.instances[0] as unknown as CleanupModal;
		modal.onConfirm(new Set());
		expect(ed.getValue()).toBe(
			`## ${WORD_JOINER}1 ${WORD_JOINER}红米\n### ${WORD_JOINER}1.1 ${WORD_JOINER}工艺`,
		);
	});

	it("笔记没命中模板：预览只剥编号、不套模板（与同名命令效果一致）", () => {
		const { p, setActiveView } = makePlugin({ pathRules: [] });
		const ed = new FakeEditor("## 1 红米\n### 1.1 工艺");
		setActiveView({ editor: ed, file: { path: "a.md" } });

		p.reviewActiveFileForeignNumbering();
		const modal = Modal.instances[0] as unknown as CleanupModal;
		expect(modal.computePreview(new Set()).map((i) => i.after)).toEqual([
			"## 红米",
			"### 工艺",
		]);
		modal.onConfirm(new Set());
		expect(ed.getValue()).toBe("## 红米\n### 工艺");
	});

	it("没有可清理项：只弹 Notice，不开确认框", () => {
		const { p, setActiveView } = makePlugin();
		setActiveView({ editor: new FakeEditor("## 红米"), file: { path: "a.md" } });
		p.reviewActiveFileForeignNumbering();
		expect(Modal.instances).toHaveLength(0);
		expect(Notice.messages.at(-1)).toContain("外来编号");
	});
});

describe("S 组：笔记内入口（M16，spec §3.24）", () => {
	const entryOf = (p: unknown) => new NoteEntry(p as never);

	it("S1/S2：toggleSkip 补 / 去行尾标记，一次事务（一次撤销）", () => {
		const { p } = makePlugin();
		const editor = new FakeEditor("# A\n## 临时讨论");
		entryOf(p).toggleSkip(editor as never, 1);
		expect(editor.getValue()).toBe("# A\n## 临时讨论 <!-- skip -->");
		expect(editor.txnCount).toBe(1);
		entryOf(p).toggleSkip(editor as never, 1);
		expect(editor.getValue()).toBe("# A\n## 临时讨论");
		expect(editor.txnCount).toBe(2);
	});

	it("S4/S5：shiftSection 一次事务改整节；S6 越界整体拒绝并提示", () => {
		const { p } = makePlugin();
		const editor = new FakeEditor("# A\n## B\n### C\n## D");
		entryOf(p).shiftSection(editor as never, 1, 1);
		expect(editor.getValue()).toBe("# A\n### B\n#### C\n## D");
		expect(editor.txnCount).toBe(1);
		const before = editor.getValue();
		entryOf(p).shiftSection(editor as never, 0, -1);
		expect(editor.getValue()).toBe(before);
		expect(editor.txnCount).toBe(1);
		expect(Notice.messages.at(-1)).toContain("1–6");
	});

	it("S9/S10：frontmatter 指向存在的模板则覆盖规则模板；不存在则回退", () => {
		const alt: Template = { ...DEFAULT_TEMPLATE, name: "学术" };
		const { p } = makePlugin({ allTemplates: [DEFAULT_TEMPLATE, alt] });
		let name: unknown = "学术";
		(
			p as unknown as { app: { metadataCache: Record<string, unknown> } }
		).app.metadataCache.getCache = () => ({ frontmatter: { [TEMPLATE_KEY]: name } });
		expect(p.getTemplateForFile("a.md")?.name).toBe("学术");
		name = "不存在的模板";
		expect(p.getTemplateForFile("a.md")?.name).toBe(DEFAULT_TEMPLATE.name);
		name = 42;
		expect(p.getTemplateForFile("a.md")?.name).toBe(DEFAULT_TEMPLATE.name);
	});

	it("S11：路径为「不编号」时选模板只提示、不弹选择器", () => {
		const { p } = makePlugin({
			pathRules: [{ pattern: "/", template: NO_NUMBERING_TEMPLATE }],
		});
		entryOf(p).chooseTemplate({ path: "a.md", extension: "md" } as never);
		expect(Notice.messages.at(-1)).toContain("路径规则");
	});

	it("S14：状态栏文本——非 md 隐藏，写入 / 仅显示 / 不编号三态", () => {
		const { p } = makePlugin({
			pathRules: [
				{ pattern: "/", template: "默认" },
				{ pattern: "V/", template: "默认", mode: "virtual" },
				{ pattern: "N/", template: NO_NUMBERING_TEMPLATE },
			],
		});
		const e = entryOf(p);
		const f = (path: string) =>
			({ path, extension: path.endsWith(".md") ? "md" : "png" }) as never;
		expect(e.statusText(f("x.png"))).toBeNull();
		expect(e.statusText(f("a.md"))).toBe("写入 · 默认");
		expect(e.statusText(f("V/a.md"))).toBe("仅显示 · 默认");
		expect(e.statusText(f("N/a.md"))).toBe("本篇不编号");
	});
});

describe("打字时建议标题链接：开 / 关（issue #10，spec §3.23，testplan Q55）", () => {
	it("关着：VC 框里本插件词典的词一律去掉；开着照常（Q55）", async () => {
		const { p } = makePlugin({ vaultFiles: { "a.md": "# 文档\n## axi" } });
		await p.setHeadingLinkSuggestEnabled(true);
		await flushPromises();
		const word = { description: "a.md", insertedText: "[[a#axi|axi]]" };
		expect(p.shouldDropVcWord(word, {})).toBe(false);
		p.settings.headingLinkSuggestEnabled = false;
		expect(p.shouldDropVcWord(word, {})).toBe(true);
	});
});

describe("本篇菜单收纳维护操作 + 「这篇不编号」顺手清编号（未发版，spec §3.24，testplan S29–S32）", () => {
	const entryOf = (p: unknown) => new NoteEntry(p as never);
	const tfile = (path: string) => Object.assign(new MockTFile(), { path, extension: "md" });
	const menuTitles = async (p: unknown, path: string) => {
		const menu = new Menu();
		await entryOf(p).buildNoteMenu(menu as never, tfile(path) as never);
		return menu.items.map((i) => i.title);
	};

	it("S29 / S32：写入笔记的清理段只有「清理手写编号…」，没有单列的清除本篇编号；仅显示笔记另有清除残留", async () => {
		const { p } = makePlugin({
			vaultFiles: { "w.md": "## 甲", "v/x.md": "## 乙" },
			pathRules: [
				{ pattern: "/", template: "默认" },
				{ pattern: "v/", template: "默认", mode: "virtual" },
			],
		});
		const w = await menuTitles(p, "w.md");
		expect(w).toContain("清理手写编号…");
		expect(w).not.toContain("清除残留编号");
		expect(w.some((t) => t.includes("清除本篇") || t.includes("清除当前文件"))).toBe(false);
		const v = await menuTitles(p, "v/x.md");
		expect(v).toEqual(expect.arrayContaining(["清理手写编号…", "清除残留编号"]));
	});

	it("S30：「这篇不编号」写 false 并剥本插件编号，手写编号不动；先属性、后剥离各一笔（撤销一次只退剥离）", async () => {
		const { p, setLeaves } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(
			["# 文档", `## ${WORD_JOINER}1 ${WORD_JOINER}甲`, "## 第三章 手写乙"].join("\n"),
		);
		setLeaves([{ editor: ed, file: { path: "a.md" } }]);
		await entryOf(p).setNoteAuto(tfile("a.md") as never, false);
		expect(ed.getValue()).toBe(
			[
				"---",
				"obsidian-auto-headings: false",
				"---",
				"# 文档",
				"## 甲",
				"## 第三章 手写乙",
			].join("\n"),
		);
		expect(ed.txnCount).toBe(2);
		expect(ed.lastChanges.every((c) => c.from.line >= 3)).toBe(true); // 最后一笔只动标题行
	});

	it("S31 ②：没有本插件编号时只写属性", async () => {
		const { p, setLeaves } = makePlugin({ autoNumber: true });
		const ed = new FakeEditor(["# 文档", "## 甲"].join("\n"));
		setLeaves([{ editor: ed, file: { path: "a.md" } }]);
		await entryOf(p).setNoteAuto(tfile("a.md") as never, false);
		expect(ed.getValue()).toBe(
			["---", "obsidian-auto-headings: false", "---", "# 文档", "## 甲"].join("\n"),
		);
		expect(Notice.messages.some((m) => m.includes("无可清除") || m.includes("没有"))).toBe(
			false,
		);
	});

	it("S30：实时预览拒绝改写已有键那一行时退回 processFrontMatter 写 false，同步回编辑器后再剥编号", async () => {
		class LivePreviewEditor extends FakeEditor {
			transaction(tx: Parameters<FakeEditor["transaction"]>[0]): void {
				if (tx.changes.some((c) => c.to && c.to.line > c.from.line && c.from.line < 3)) {
					this.txnCount++;
					return; // 整笔丢弃
				}
				super.transaction(tx);
			}
		}
		const { p, setLeaves } = makePlugin({ autoNumber: true });
		const ed = new LivePreviewEditor(
			[
				"---",
				"obsidian-auto-headings: true",
				"---",
				`## ${WORD_JOINER}1 ${WORD_JOINER}甲`,
			].join("\n"),
		);
		const file = tfile("a.md");
		setLeaves([{ editor: ed, file }]);
		const fm: Record<string, unknown> = { "obsidian-auto-headings": true };
		const processFrontMatter = vi.fn(
			async (_f: unknown, fn: (fm: Record<string, unknown>) => void) => {
				fn(fm);
				ed.setValue(ed.getValue().replace(": true", ": false")); // 模拟磁盘改动同步回编辑器
			},
		);
		(
			p as unknown as { app: { fileManager: Record<string, unknown> } }
		).app.fileManager.processFrontMatter = processFrontMatter;
		expect(await p.pauseNoteAndStripNumbering("a.md")).toBe(true);
		expect(ed.getValue()).toBe(
			["---", "obsidian-auto-headings: false", "---", "## 甲"].join("\n"),
		);
		expect(fm).toEqual({ "obsidian-auto-headings": false });
	});

	it("笔记没在任何编辑器里打开：返回 false，交给调用方只写属性", async () => {
		const { p } = makePlugin();
		expect(await p.pauseNoteAndStripNumbering("nowhere.md")).toBe(false);
	});
});
