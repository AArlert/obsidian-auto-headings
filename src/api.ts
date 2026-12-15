import type { TFile } from "obsidian";

/**
 * Auto Headings 的只读公共接口（插件 id 为 `auto-headings`）。
 * 仅返回「仅显示」模式下可供大纲显示的编号。未启用、读取失败或插件已卸载时返回空结果。
 */
export interface AutoHeadingsApi {
	/** 接口版本，独立于插件版本。 */
	readonly version: 1;
	/**
	 * 一篇笔记的编号快照。键是 0 起的源行号，值是带间隔符的显示前缀，无不可见标记。
	 * 不编号的标题和残留旧编号的标题不在表内。渲染整个大纲请优先使用这个批量接口。
	 */
	getHeadingNumbers(file: TFile): Promise<ReadonlyMap<number, string>>;
	/** 单个源行的显示前缀。未编号或行号无效返回 undefined。 */
	getHeadingNumber(file: TFile, line: number): Promise<string | undefined>;
	/** 当前是否允许此文件显示虚拟编号。即使允许，也可能没有可编号的标题。 */
	isEnabled(file: TFile): Promise<boolean>;
	/**
	 * 文件内容 / 路径或设置变化后，请重新查询。null 表示全局失效（含插件卸载）。
	 * 返回取消订阅函数，可交给调用方的 Plugin.register。
	 */
	onChange(callback: (file: TFile | null) => void): () => void;
}
