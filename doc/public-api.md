# Display heading numbers in another Obsidian plugin

Auto Headings **1.3.3** introduces **API v1**. In **Display only** mode, numbers appear in Obsidian while the Markdown headings stay unchanged. An outline plugin can request the same display prefixes without reading templates, inspecting the DOM or modifying the note.

## Match rows by source line

Fetch one snapshot per file and use `heading.position.start.line` from Obsidian's `HeadingCache`. The key is the **zero-based line in the Markdown source**. It stays meaningful for duplicate titles and for outlines that hide or reorder rows.

```ts
const numbers = await api.getHeadingNumbers(file);
for (const { heading, labelEl } of rows) {
    const prefix = numbers.get(heading.position.start.line) ?? "";
    labelEl.textContent = prefix + heading.heading;
}
```

A prefix such as `"1.2 "` already includes the configured separator. Preserve its spacing and render it as text. Always start from the original heading so repeated renders never stack numbers. Keep the original text for links and navigation.

## API v1

The plugin instance exposes `.api`. See the [TypeScript interface](../src/api.ts) for `AutoHeadingsApi`. The API version is independent of the plugin version.

| Member | Result |
| --- | --- |
| `version` | The number `1`. Check this before calling any methods. |
| `getHeadingNumbers(file: TFile)` | `Promise<ReadonlyMap<number, string>>` containing the prefixes to display. Each call returns a snapshot. |
| `getHeadingNumber(file: TFile, line: number)` | `Promise<string \| undefined>` for one source line. Missing entries resolve to `undefined`. |
| `isEnabled(file: TFile)` | `Promise<boolean>` indicating whether display-only numbering applies. A file can qualify even if it has no numbered headings. |
| `onChange(callback)` | Registers `(file: TFile \| null) => void` and returns an unsubscribe function. A file invalidates that note's snapshot. `null` invalidates all snapshots. |

Queries prefer an open editor's current text and otherwise use Obsidian's cached file read. They work with closed Markdown files. In **Write to file** mode the heading already contains its number, so the map is empty. Disabled or unreadable notes also return an empty map. Individual entries are omitted for skipped headings, excluded levels and headings with leftover Auto Headings prefixes.

## Optional integration and cleanup

Obsidian's `app.plugins.getPlugin` lookup is an **undocumented Obsidian interface**. Keep it in one place and tolerate its absence. The example below uses a local subset of the API and needs no runtime dependency on Auto Headings.

```ts
import type { App, Component, TFile } from "obsidian";

type Numbers = ReadonlyMap<number, string>;
type Api = {
    version: 1;
    getHeadingNumbers(file: TFile): Promise<Numbers>;
    onChange(callback: (file: TFile | null) => void): () => void;
};

function lookup(app: App): Api | undefined {
    const { plugins } = app as App & {
        plugins?: { getPlugin?(id: string): { api?: Api } | null };
    };
    const api = plugins?.getPlugin?.("auto-headings")?.api;
    return api?.version === 1 ? api : undefined;
}

export function bindNumbers(
    app: App,
    owner: Component,
    currentFile: () => TFile | null,
    paint: (numbers: Numbers) => void,
) {
    let api: Api | undefined;
    let unsubscribe: (() => void) | undefined;
    let generation = 0;
    let disposed = false;

    async function refresh() {
        if (disposed) return;
        const request = ++generation;
        const next = lookup(app);
        if (api !== next) {
            unsubscribe?.();
            api = next;
            unsubscribe = api?.onChange((changed) => {
                if (!changed || changed.path === currentFile()?.path) void refresh();
            });
        }

        const file = currentFile();
        const numbers = api && file
            ? await api.getHeadingNumbers(file).catch(() => new Map<number, string>())
            : new Map<number, string>();
        if (request === generation && file === currentFile()) paint(numbers);
    }

    owner.register(() => {
        disposed = true;
        generation++;
        unsubscribe?.();
    });
    void refresh();
    return refresh;
}
```

Call `bindNumbers` once per outline view, passing that view as `owner`. Use the file **shown in that view**, which may differ from the active note in a split workspace. Have `paint` update existing row labels and clear old prefixes on an empty map.

Call the returned `refresh()` whenever your outline rebuilds its rows or switches files. This also picks up Auto Headings if it loaded later. The request counter prevents a slow lookup from painting over a newer result or updating a closed view.

Auto Headings sends file updates when Obsidian refreshes metadata and when a file is renamed or deleted. Settings changes and plugin unload trigger a global refresh. Metadata can lag behind live edits, so refresh again when your row positions catch up.
