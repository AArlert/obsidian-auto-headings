import type { TFile } from "obsidian";
import type { AutoHeadingsApi } from "../api";
import type { VirtualHeadingLabel } from "./compute";

type Listener = (file: TFile | null) => void;
type Labels = VirtualHeadingLabel[] | null;
type ReadLabels = (file: TFile) => Promise<Labels>;

/**
 * 隔离大纲的内部编号缓存与第三方插件。只公开冻结的查询对象，调用方无法写入或触发通知。
 * 每次批量查询都复制一份 Map；同一批标签的单行查询共用索引，生命周期跟随大纲缓存。
 */
export class PublicHeadingNumbers {
	private readonly listeners = new Set<Listener>();
	private readonly pending = new Map<TFile, Promise<Labels>>();
	private readonly indexes = new WeakMap<VirtualHeadingLabel[], Map<number, string>>();

	constructor(private read: ReadLabels | null) {}

	/** 对外暴露的唯一对象，卸载后即使调用方持有旧引用也不会继续读取笔记。 */
	readonly api: AutoHeadingsApi = Object.freeze<AutoHeadingsApi>({
		version: 1,
		getHeadingNumbers: async (file) => new Map(await this.numbers(file)),
		getHeadingNumber: async (file, line) => (await this.numbers(file))?.get(line),
		isEnabled: async (file) => (await this.numbers(file)) !== null,
		onChange: (callback) => {
			if (this.read) this.listeners.add(callback);
			return () => {
				this.listeners.delete(callback);
			};
		},
	});

	private async numbers(file: TFile): Promise<Map<number, string> | null> {
		if (!this.read || file.extension !== "md") return null;
		// 同轮并发请求（例如大纲栏和完整面板）共用一次读取。
		let task = this.pending.get(file);
		if (!task) {
			task = this.read(file).catch(() => null);
			this.pending.set(file, task);
		}
		const labels = await task;
		if (this.pending.get(file) === task) this.pending.delete(file);
		if (!this.read || !labels) return null;
		let index = this.indexes.get(labels);
		if (!index) {
			index = new Map();
			for (const heading of labels) {
				if (heading.label !== null && !heading.staleRange) {
					index.set(heading.lineIndex, heading.label);
				}
			}
			this.indexes.set(labels, index);
		}
		return index;
	}

	/** 元数据、文件路径或设置变化。各订阅者相互隔离，包括异步回调抛出的异常。 */
	notify(file: TFile | null): void {
		if (file) this.pending.delete(file);
		else this.pending.clear();
		for (const listener of [...this.listeners]) {
			try {
				Promise.resolve(listener(file)).catch(() => {});
			} catch {
				/* 第三方插件抛错不能阻断本插件的事件处理。 */
			}
		}
	}

	/** 清除外部引用，并给订阅者最后一次清理显示的机会。 */
	dispose(): void {
		this.read = null;
		this.notify(null);
		this.listeners.clear();
	}
}
