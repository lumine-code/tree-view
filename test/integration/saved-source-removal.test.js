const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
describe("Saved document file removal", () => {
  let tree, editor, directory, file, extra, main;
  beforeEach(async (t) => {
    // Earlier lifecycle specs can unload the package and retire its constructors.
    const TreeView = require("../../lib/tree-view");
    globalThis.attachToDOM(lumine.workspace.getElement());
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "tree-source-remove-")),
    );
    // Use a settled file so fresh-file metadata updates do not race the preflight.
    file = path.join(__dirname, "../../spec", "fixtures", "saved-source.txt");
    lumine.project.setPaths([]);
    editor = await lumine.workspace.open(file, { opener: "text-editor" });
    tree = new TreeView({});
    lumine.config.set("tree-view.confirmDelete", false);
    t.mock.method(lumine.shell, "trashItem", async () => {});
  });
  afterEach(async () => {
    await main?.deactivate();
    main = null;
    await lumine.workspace.discardEditorWindows();
    extra = null;
    editor?.destroy();
    await tree?.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    const parent = fs.realpathSync.native(os.tmpdir()),
      relative = path.relative(parent, directory);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw Error("Fixture escaped scratch");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  it("reveals the source from the invoking editor window", async (t) => {
    const TreeViewPackage = require("../../lib/tree-view-package");
    lumine.project.setPaths([directory]);
    extra = await lumine.workspace.openEditorWindow({ show: false });
    const secondary = lumine.workspace.buildTextEditor();
    secondary.getBuffer().setPath(path.join(directory, "secondary.txt"));
    extra.getEditorContainer().getActivePane().activateItem(secondary, { activatePane: true });
    lumine.workspace.paneForItem(editor).activate();
    main = new TreeViewPackage();
    main.initialize();
    main.activate();
    const revealPath = t.mock.fn(async () => {});
    const getTreeViewInstanceResult = {
      revealPath,
      revealActiveFile: (options) => revealPath(editor.getPath(), options),
    };
    t.mock.method(main, "getTreeViewInstance", () => getTreeViewInstanceResult);
    assert.equal(
      lumine.commands.canDispatch(extra.getElement(), "tree-view:reveal-active-file"),
      true,
    );
    await lumine.commands.dispatch(extra.getElement(), "tree-view:reveal-active-file");
    assert.deepEqual(
      revealPath.mock.calls.map((call) => call.arguments),
      [
        [
          secondary.getPath(),
          {
            show: true,
            navigation: true,
          },
        ],
      ],
    );
  });
  it("does not offer reveal with no project root", async () => {
    const TreeViewPackage = require("../../lib/tree-view-package");
    main = new TreeViewPackage();
    main.initialize();
    main.activate();
    assert.equal(
      lumine.commands.canDispatch(editor.getElement(), "tree-view:reveal-active-file"),
      false,
    );
    lumine.project.setPaths([path.dirname(file)]);
    assert.equal(
      lumine.commands.canDispatch(editor.getElement(), "tree-view:reveal-active-file"),
      true,
    );
  });
  it("removes the saved file even when no tree entry was materialized", async () => {
    const contents = fs.readFileSync(file, "utf8");
    assert.equal(tree.treeEntryForPath(file), null);
    await tree.removeSelectedEntries({ target: editor.getElement() });
    assert.deepEqual(
      lumine.shell.trashItem.mock.calls.map((call) => call.arguments),
      [[file]],
    );
    assert.equal(fs.readFileSync(file, "utf8"), contents);
  });
});
