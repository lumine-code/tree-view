# tree-view

Explore and open project files in a tree-like view of your directories.

Fork of [pulsar-edit/pulsar](https://github.com/pulsar-edit/pulsar) (`packages/tree-view`).

## Features

- **Configurable click behavior**: open files and expand folders on single or double click.
- **Opening gestures**: choose how to open an entry, open it externally, or reveal it in the file manager.
- **Flexible sorting**: choose locale-aware or natural sort, list folders before files, and sort files by name or by extension followed by name.
- **Sticky navigation**: keep the project root and as many expanded ancestors as fit above a full content row while scrolling.
- **Native clipboard**: copy or cut entries across windows and external applications while preserving platform-specific duplicate names.
- **Responsive file operations**: copy and move entries in a separate process with a cancellable operation queue.
- **Language-aware file operations**: let integrations update references before a create, rename, move, copy, or delete proceeds.
- **Live file updates**: show Git-aware buffer status and batch filesystem changes to keep the tree responsive.
- **Virtual root sections**: let external packages inject their own root sections above the project folders.

![Browse a project tree beside the source editor.](.github/demo.png)

## Installation

To install `tree-view` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/tree-view`.

## Commands

Commands available in `lumine-workspace`:

- `tree-view:show`: show the tree view,
- `tree-view:toggle`: toggle the tree view,
- `tree-view:toggle-focus`: open and focus the tree view, or return focus to the editor if already focused,
- `tree-view:reveal-active-file`: reveal the active file in the tree view,
- `tree-view:add-file`: create a new file,
- `tree-view:add-folder`: create a new folder,
- `tree-view:duplicate`: duplicate the selected entry,
- `tree-view:remove`: delete the selected entries,
- `tree-view:rename`: rename the selected entry,
- `tree-view:toggle-side`: move the tree view to the other side of the window.

Commands available in `.tree-view`:

- `tree-view:expand-item`: expand the selected folder, or select its first child when already expanded,
- `tree-view:recursive-expand-directory`: recursively expand the selected directory,
- `tree-view:collapse-directory`: collapse the selected directory,
- `tree-view:recursive-collapse-directory`: recursively collapse the selected directory,
- `tree-view:collapse-all`: collapse all directories,
- `tree-view:open-selected-entry`: open the selected file or expand or collapse the selected folder,
- `tree-view:open-selected-entry-right`: open the selected entry in a split to the right,
- `tree-view:open-selected-entry-left`: open the selected entry in a split to the left,
- `tree-view:open-selected-entry-up`: open the selected entry in a split above,
- `tree-view:open-selected-entry-down`: open the selected entry in a split below,
- `tree-view:open-selected-entry-in-pane-1..9`: open the selected entry in the numbered pane,
- `tree-view:move`: move or rename the selected entry,
- `tree-view:copy`: copy the selected entries,
- `tree-view:cut`: cut the selected entries,
- `tree-view:paste`: paste entries,
- `tree-view:copy-full-path`: copy the full path of the selected entry,
- `tree-view:copy-project-path`: copy the project-relative path of the selected entry,
- `tree-view:unfocus`: return focus to the editor,
- `tree-view:toggle-vcs-ignored-files`: toggle visibility of VCS-ignored files,
- `tree-view:toggle-ignored-names`: toggle visibility of ignored names,
- `tree-view:remove-project-folder`: remove the selected project folder.

Commands available in `.tree-view-dialog`:

- `tree-view:select-name`: select the whole name in the add, move and duplicate dialogs, or the base name when the whole name is already selected,
- `tree-view:confirm`: create, duplicate or move the file and leave it closed, which is what confirming the dialog does,
- `tree-view:confirm-and-update-references`: rename or move the entry and ask language servers to update references, available only in the rename dialog,
- `tree-view:confirm-and-open`: create, duplicate or move the file and open it at its new path,
- `tree-view:confirm-and-open-via-launcher`: create a new file and choose how to open it with Launcher, available only in the new-file dialog.

## Usage

With Auto Reveal enabled, the tree follows the active file. When another dock tab covers the tree or the dock is hidden, the selection still follows loaded entries. On return, the tree expands only the latest active path and respects any newer selection.

Alt+click opens Launcher for the clicked entry. Ctrl+Alt+click opens entries externally and Shift+Alt+click reveals them in the file manager. Both external gestures act on the whole selection when you click an entry in it. Clicking an unselected entry selects and acts on that entry alone.

The ordinary rename confirmation changes the path without waiting for language servers to rewrite references. Choose Confirm and Update References when you want those edits; preparing them can take longer while a server analyzes the project.

Tree view moves update the paths of open documents in the initiating workspace while preserving edits and view state. External renames follow the separate [document-move policy](https://github.com/lumine-code/lumine/blob/master/docs/file-watching.md#document-moves), keeping unsaved contents at their original path.

When two items in a drag or cut-and-paste operation would land at the same path, Tree View asks once before moving anything.

- **Keep all** uses the first available names, such as `model.png`, `model (2).png` and `model (3).png`. It preserves existing files and reserves names explicitly included in the selection. Folders that share a destination get separate names.
- **Skip conflicts** leaves every item with a conflicting name in place and moves the rest.
- **Cancel** leaves the entire selection in place.

If only one file targets an existing file, the usual replace, skip and cancel choices still apply. Copying continues to use the Duplicate Copy Name Style setting.

While you drag, the tree keeps rows in place so the folder under the pointer stays put. Entries that disappear from their original location are dimmed and crossed out. You can still scroll, but you cannot drop onto a crossed-out folder. The tree updates when you drop or cancel.

## Services

- [`tree-view.sorting`](docs/tree-view.sorting.md): provided to sort a list of paths in expanded tree order and observe changes to sorting preferences.
- [`tree-view.directory`](docs/tree-view.directory.md): provided to list sibling files using the tree's sorting and visibility settings, observe policy changes and watch directory membership.
- [`tree-view.selection`](docs/tree-view.selection.md): provided to read selected paths and entries at event targets, look up the element for a path, and reveal a path in the tree.
- [`tree-view.roots`](docs/tree-view.roots.md): provided to let external packages register virtual root sections above the project folders.
- [`tree-view.file-operations`](docs/tree-view.file-operations.md): provided to let integrations prepare for and observe file creation, copying, moving, renaming and deletion.
- `busy-signal`: consumed to report copy and move operations on the busy indicator.
- `launcher`: consumed to choose how to open a clicked entry or a newly created file.
- `open-external`: consumed to open or reveal selected entries with modified clicks.
- `project-list`: consumed to open the project picker in the window containing the empty view's "List projects" button.
- `recent-list`: consumed to add a "Reopen a project" button to the empty project view.

## Customization

Choose **Classic** (the default) or **Indent Guides** under the Tree View package settings. Classic uses conventional directory chevrons without hierarchy rails.

Adjust the tree's appearance by adding CSS to your `styles.css`. For example, to enlarge the entry text, loosen the row spacing, and restyle the indentation guides:

```css
.tree-view {
  font-size: 14px;
  line-height: 1.6;
  --tree-view-indent-size: 18px;
  --tree-view-indent-guide-color: var(--text-color-faded);
}
```

Focused rows and sticky headers use the package-owned `--tree-view-selection-background-color` and `--tree-view-selection-foreground-color` pair on `.tree-view`; their defaults follow the shared accent background and foreground. Override those two properties together to change the tree's focused selection without recoloring its buttons. Unfocused selection follows `--background-color-selected` and `--text-color-selected`.

File-operation dialog paths are limited to 32768 UTF-16 units before extraction. Oversized drafts remain intact, and shortening them restores confirmation and name selection. Pending operation preparation follows the buffer revision instead of repeatedly reading the path text.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
