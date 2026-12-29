# tree-view.sorting

Order a list of file paths as they would appear in an expanded tree containing those paths.

## Registration

Tree View provides version `1.0.0` through `provideTreeViewSorting()`.

```json
{
  "consumedServices": {
    "tree-view.sorting": {
      "versions": { "^1.0.0": "consumeTreeViewSorting" }
    }
  }
}
```

## Contract

```ts
type TreeViewSorting = {
  sortPaths(paths: readonly string[]): Promise<string[]>;
  onDidChange(callback: () => void): Disposable;
};
```

Pass paths relative to a common root using native separators or forward slashes. The result is a new array that preserves spelling, separators and duplicate paths. Each final component represents a file. A file can share its name with a directory, as when a commit replaces a file with a directory.

The service builds the hierarchy in memory and sorts siblings at each level using `sortMethod`, `sortByBase`, `sortFoldersBeforeFiles` and `sortByExtension`. It reads no files and applies no visibility filters. Hidden and deleted paths remain in the result. Folder expansion and compact folder labels have no effect. When files are grouped by extension among folders, folder positions depend on the siblings supplied in the call.

Each call uses the preferences at its start and can yield while processing large lists. Subscribe to `onDidChange` to invalidate cached or pending results when sorting preferences change. Dispose the subscription when disconnecting. Consumers should provide a fallback when Tree View is unavailable.

## Example

```js
// With folders first and numeric sorting enabled.
await sorting.sortPaths(["README.md", "src/file10.js", "src/lib/a.js", "src/file2.js"]);
// ["src/lib/a.js", "src/file2.js", "src/file10.js", "README.md"]
```
