# tree-view.sorting

Order a list of file paths as they would appear in an expanded tree containing those paths.

## Registration

Tree View provides version `1.1.0` through `provideTreeViewSorting()`.

```json
{
  "consumedServices": {
    "tree-view.sorting": {
      "versions": { "^1.1.0": "consumeTreeViewSorting" }
    }
  }
}
```

## Contract

```ts
type Options<T> = { getPath?: (item: T) => string | undefined; signal?: AbortSignal };
type TreeViewSorting = {
  sortPaths<T = string>(items: readonly T[], options?: Options<T>): Promise<T[]>;
  sortProjectPaths<T = string>(items: readonly T[], options?: Options<T>): Promise<T[]>;
  sortEntries<T extends { name: string; kind: "file" | "directory" }>(
    entries: readonly T[],
    options?: { signal?: AbortSignal },
  ): Promise<T[]>;
  onDidChange(callback: () => void, options?: { project?: boolean }): Disposable;
};
```

For `sortPaths`, pass paths relative to a common root using native separators or forward slashes. The result is a new array that preserves spelling, separators and duplicate paths. Each final component represents a file. A file can share its name with a directory, as when a commit replaces a file with a directory.

Use `sortProjectPaths` for absolute paths. Files follow project folder order. Lumine assigns nested paths to the most specific matching root. External paths follow project files in tree order, then items without paths keep their input order. Subscribe with `onDidChange(callback, { project: true })` to include changes to project roots.

Both path methods accept records with a `getPath` callback. They return the original records and keep equal paths in input order. To order siblings in an existing hierarchy, call `sortEntries` with the direct children, including empty directories. All three methods accept an abort signal. Keep input records stable until the call settles.

The service builds the hierarchy in memory and sorts siblings at each level using `sortMethod`, `sortByBase`, `sortFoldersBeforeFiles` and `sortByExtension`. It reads no files and applies no visibility filters. Hidden and deleted paths remain in the result. Folder expansion and compact folder labels have no effect. When files are grouped by extension among folders, folder positions depend on the siblings supplied in the call.

Each call uses the preferences at its start and can yield while processing large lists. Subscribe to `onDidChange` to invalidate cached or pending results when sorting preferences change. Dispose the subscription when disconnecting. Consumers should provide a fallback when Tree View is unavailable.

## Example

```js
// With folders first and numeric sorting enabled.
await sorting.sortPaths(["README.md", "src/file10.js", "src/lib/a.js", "src/file2.js"]);
// ["src/lib/a.js", "src/file2.js", "src/file10.js", "README.md"]
```
