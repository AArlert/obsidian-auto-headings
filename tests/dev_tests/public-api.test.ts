import { MarkdownView, TFile, type App, type PluginManifest } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import AutoHeadingsPlugin from "../../src/main";
import { NoteEntry } from "../../src/noteentry";
import { WORD_JOINER } from "../../src/numbering";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

/** 跑插件真实加载和卸载路径。只替换状态栏与工作区等宿主环境，不替换模板或编号引擎。 */
async function setup(content = "## 一节") {
	vi.stubGlobal("activeDocument", {});
	vi.stubGlobal("window", globalThis);
	vi.spyOn(NoteEntry.prototype, "register").mockImplementation(() => {});
	const file = Object.assign(new TFile(), { path: "note.md", extension: "md" });
	const cachedRead = vi.fn(async () => content);
	const events = new Map<string, (file: TFile, oldPath?: string) => void>();
	const workspace = {
		on: vi.fn(),
		onLayoutReady: vi.fn(),
		getLeavesOfType: vi.fn((): { view: MarkdownView }[] => []),
		getActiveViewOfType: vi.fn((): MarkdownView | null => null),
	};
	const vault = {
		on: events.set.bind(events),
		adapter: { exists: async () => false },
		getAbstractFileByPath: vi.fn((path: string) => (file.path === path ? file : null)),
		cachedRead,
	};
	const metadataCache = { on: events.set.bind(events) };
	const plugin = new AutoHeadingsPlugin(
		{ workspace, vault, metadataCache } as unknown as App,
		{ id: "auto-headings", dir: "plugins/auto-headings" } as PluginManifest,
	);
	plugin.registerMarkdownCodeBlockProcessor = vi.fn();
	expect(plugin.api).toBeUndefined();
	await plugin.onload();
	plugin.settings.autoNumber = true;
	return { plugin, api: plugin.api!, events, file, vault, workspace, cachedRead };
}

describe("V82：公共大纲编号 API", () => {
	it("返回源行号和显示前缀的独立快照，跳过残留编号和未编号的标题", async () => {
		const wj = WORD_JOINER;
		const { api, file, plugin, cachedRead } = await setup(
			`# 书名\r\n## 内容\r\n### 重复\r\n正文\r\n### 重复\r\n## ${wj}7 ${wj}残留`,
		);
		expect(api.version).toBe(1);
		expect(Object.isFrozen(api)).toBe(true);
		const compute = vi.spyOn(plugin, "virtualNumberingFor");
		const [snapshot, enabled] = await Promise.all([
			api.getHeadingNumbers(file),
			api.isEnabled(file),
		]);
		expect(enabled).toBe(true);
		expect([...snapshot]).toEqual([
			[1, "1 "],
			[2, "1.1 "],
			[4, "1.2 "],
		]);
		expect(cachedRead).toHaveBeenCalledTimes(1);
		(snapshot as Map<number, string>).clear();
		expect(await api.getHeadingNumber(file, 2)).toBe("1.1 ");
		expect(await api.getHeadingNumber(file, -1)).toBeUndefined();
		expect(compute).toHaveBeenCalledTimes(1);
	});

	it("编辑中的内容优先于磁盘，未打开文件读取失败时安全降级", async () => {
		const { api, file, workspace, cachedRead } = await setup();
		const view = Object.assign(new MarkdownView(), {
			getMode: () => "source",
			file,
			editor: { getValue: () => "正文\n## 新" },
		});
		workspace.getLeavesOfType.mockReturnValue([{ view }]);
		expect(await api.getHeadingNumber(file, 1)).toBe("1 ");
		expect(cachedRead).not.toHaveBeenCalled();
		workspace.getLeavesOfType.mockReturnValue([]);
		cachedRead.mockRejectedValue(new Error("不可读"));
		expect(await api.isEnabled(file)).toBe(false);
		expect((await api.getHeadingNumbers(file)).size).toBe(0);
	});

	it("空文档可以启用，写入模式、单篇关闭及多数手写编号不提供虚拟编号", async () => {
		const { plugin, file, api, cachedRead } = await setup("");
		expect(await api.isEnabled(file)).toBe(true);
		expect((await api.getHeadingNumbers(file)).size).toBe(0);
		cachedRead.mockResolvedValue("---\nobsidian-auto-headings: false\n---\n## 甲");
		expect(await api.isEnabled(file)).toBe(false);
		cachedRead.mockResolvedValue("## 1. 引言\n## 2. 方法");
		expect(await api.isEnabled(file)).toBe(false);
		cachedRead.mockResolvedValue("## 甲");
		plugin.settings.pathRules[0].mode = "write";
		plugin.refreshVirtualViews();
		expect(await api.getHeadingNumber(file, 0)).toBeUndefined();
	});

	it("元数据、改名、删除、设置更新通知和取消订阅，第三方异常不阻断后续回调", async () => {
		const { plugin, api, file, events, vault } = await setup();
		const handler = vi.fn();
		api.onChange(() => {
			throw Error();
		});
		api.onChange(async () => {
			throw Error();
		});
		const unsubscribe = api.onChange(handler);
		events.get("changed")!(file);
		file.path = "renamed.md";
		events.get("rename")!(file, "note.md");
		vault.getAbstractFileByPath.mockReturnValue(null);
		events.get("delete")!(file);
		expect(await api.isEnabled(file)).toBe(false);
		plugin.refreshVirtualViews();
		unsubscribe();
		plugin.refreshVirtualViews();
		plugin.onunload();
		expect(handler.mock.calls).toEqual([[file], [file], [file], [null]]);
	});

	it("卸载通知全局失效，未完成的异步读取和旧 API 引用不再返回编号", async () => {
		const { plugin, api, file, cachedRead } = await setup();
		const listener = vi.fn();
		api.onChange(listener);
		const result = api.getHeadingNumber(file, 0);
		plugin.onunload();
		expect(listener.mock.calls).toEqual([[null]]);
		expect(plugin.api).toBeUndefined();
		expect(await result).toBeUndefined();
		expect(await api.isEnabled(file)).toBe(false);
		expect(cachedRead).toHaveBeenCalledTimes(1);
	});
});
