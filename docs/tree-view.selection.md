# tree-view.selection

Read the tree selection or the entry at an event target, find the element for a path, and reveal a path.

|             |                                                             |
| ----------- | ----------------------------------------------------------- |
| Version     | `1.0.0`                                                     |
| Provided by | `provideTreeViewSelection()` returning selection operations |
| Consumed by | `consumeTreeViewSelection(provider, delivery)`              |
| Owner       | `tree-view` (bundled)                                       |

This is how a package acts on "the files the user has selected" — a publish command, a formatter, a linter run, a clipboard operation. The service reads the selection and reveals paths without changing the project folders.

## Registration

In your `package.json`:

```json
{
  "consumedServices": {
    "tree-view.selection": {
      "versions": { "^1.0.0": "consumeTreeViewSelection" }
    }
  }
}
```

## Contract

```ts
type TreeViewSelection = {
  getSelectionSnapshot(): Readonly<{
    count: number;
    removableCount: number;
    directoryCount: number;
    paths: readonly string[];
    entries: readonly { path: string; kind: string; projectRoot: boolean; removable: boolean }[];
    primary: { path: string; kind: string; projectRoot: boolean; removable: boolean } | null;
  }>;
  getEntryForTarget(
    target?: EventTarget | null,
  ): { path: string; kind: "file" | "directory" } | { path: null; kind: "synthetic-root" } | null;
  onDidChangeSelection(callback: (snapshot: object) => void): Disposable;
  selectedPaths(): string[];
  entryForPath(entryPath: string): HTMLElement | undefined;
  revealPath(
    filePath: string,
    options?: {
      show?: boolean;
      focus?: boolean;
      center?: boolean;
      expandTarget?: boolean;
      navigation?: boolean;
    },
  ): Promise<"revealed" | "not-found" | "excluded" | "cancelled">;
};
```

| Member                    | Description                                                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `selectedPaths()`         | Absolute paths of the selected entries in tree order, including selected descendants of selected directories.                    |
| `entryForPath(entryPath)` | The mounted element for the path. When no matching entry is visible, the lookup can return the closest visible project ancestor. |
| `revealPath(filePath)`    | Expands the tree to an absolute path within a current project root, selects the entry, and scrolls it into view.                 |

`getSelectionSnapshot()` and `onDidChangeSelection()` are passive. The snapshot is immutable and is empty before the tree exists. Use its cached `count`, `paths` or `primary` in command availability predicates. The subscription observes snapshot changes and returns a disposable. Tree selection changes also invalidate command availability.

`getEntryForTarget()` reads the row under the supplied target in the current tree view, including sticky headers. It returns an absolute path and kind for a file or directory. A virtual section header has kind `"synthetic-root"` and a `null` path. A target outside a row in the current view returns `null`. The lookup reads neither the filesystem nor the selection and leaves the view unopened if it does not exist.

`selectedPaths()` and `entryForPath()` can create the tree during the activation. `selectedPaths()` returns an empty array when the selection is empty. `entryForPath()` returns `undefined` when its lookup result has no mounted element.

| Result        | Meaning                                                                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `"revealed"`  | The target was selected and scrolled into view, and any required watcher setup has finished.                                                  |
| `"not-found"` | The target is missing, outside the project roots or specified by an invalid path.                                                             |
| `"excluded"`  | A tree filter hides the target or one of its ancestors. The tree can determine this before reading a hidden directory.                        |
| `"cancelled"` | A newer reveal, another selection action, a root update or retirement of the view or activation took precedence while the reveal was pending. |

Unexpected errors surfaced by opening or expanding the tree reject the promise while the request is current.

## Minimal example

```js
const { ServiceSelection } = require("lumine");

module.exports = {
  activate() {
    this.tree = new ServiceSelection();
  },

  consumeTreeViewSelection(provider, delivery) {
    return this.tree.add(provider, delivery);
  },

  formatSelection() {
    for (const filePath of this.tree.current?.selectedPaths() ?? []) {
      this.format(filePath);
    }
  },

  deactivate() {
    this.tree.dispose();
  },
};
```

## Behavior

`selectedPaths()` reflects the tree's current selection. A command that works from both the tree and the editor can use the tree selection when the tree has focus and the active editor's path otherwise.

`entryForPath()` describes the mounted tree. For a path inside a collapsed directory it can return an ancestor's row. Use filesystem metadata to test whether a path exists on disk.

`revealPath()` loads ancestor listings asynchronously and publishes the newly opened branch together. It selects and scrolls to the target once the listings are ready, then waits for any remaining watcher setup before settling. Cancellation leaves any branch or selection already published in place until other UI actions change it.

Pass `show: true` to open the tree or `focus: true` to open and focus it. The focus default comes from `tree-view.focusOnReveal`. Pass `center: false` to scroll the row into view without centering it, or `expandTarget: false` to preserve the target directory's expansion state.

Pass `navigation: true` for an explicit navigation action such as revealing a favourite. Once the target is selected, the tree reveals its transient scrollbar even when the target is already visible. The option defaults to `false`.

Each service object belongs to one package activation and follows the current tree view if it closes and reopens during that activation.

## Teardown

Create a new `ServiceSelection` on each activation. Return the disposable from `add(provider, delivery)` so Lumine can retire each registration independently. Read `current` when an operation starts. It falls back to the most recent remaining provider, including while another consumer is handling withdrawal.

The optional `ServiceSelection` callback `onDidChange` reports a change of provider. Use the provider's `onDidChangeSelection` to observe changes to the selected entries. Release those subscriptions when their provider disappears.

After the tree activation ends, retained methods return an empty snapshot, an empty path array, `null` for a target lookup, `undefined` for a path lookup, a no-op selection subscription or a promise that resolves to `"cancelled"`.

## Versioning

Use `^1.0.0` for the contract documented above.
