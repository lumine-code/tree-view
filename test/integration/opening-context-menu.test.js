const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");
const { CompositeDisposable } = require("lumine");

function currentPackageRequire() {
  const pack =
    lumine.packages.getLoadedPackage("tree-view") ??
    lumine.packages.loadPackage(path.resolve(__dirname, "../.."));
  return createRequire(path.join(pack.path, "package.json"));
}

describe("Tree View opening context-menu group", () => {
  let tree, file, folder, disposables, humanizeKeystroke, previousExternalContextMenu;

  beforeEach(async () => {
    lumine.project.setPaths([]);
    const TreeView = currentPackageRequire()("./lib/tree-view");
    const coreRequire = createRequire(
      path.join(lumine.application.getResourcePath(), "package.json"),
    );
    ({ humanizeKeystroke } = coreRequire("@lumine-code/underscore-plus"));
    tree = new TreeView();
    lumine.workspace.getLeftDock().getActivePane().getElement().appendChild(tree.element);
    globalThis.attachToDOM(lumine.workspace.getElement());
    file = document.createElement("li");
    file.className = "entry file";
    file.setAttribute("is", "tree-view-file");
    folder = document.createElement("li");
    folder.className = "entry directory collapsed";
    tree.list.append(file, folder);
    const packageMenus = (name) => {
      const pack = lumine.packages.loadPackage(
        name === "tree-view" ? path.resolve(__dirname, "../..") : name,
      );
      return pack.menus.find(([menuPath]) => /main\.jsonc?$/.test(menuPath))[1]["context-menu"];
    };
    disposables = new CompositeDisposable(
      lumine.contextMenu.add(packageMenus("tree-view")),
      lumine.contextMenu.add(packageMenus("launcher")),
    );
    await lumine.packages.activatePackage("open-external");
    previousExternalContextMenu = lumine.config.get("open-external.showTreeViewContextMenu");
    lumine.config.set("open-external.showTreeViewContextMenu", true);
    const pack = lumine.packages.getLoadedPackage("tree-view");
    for (const [keymapPath, keymap] of pack.keymaps)
      disposables.add(lumine.keymaps.add(keymapPath, keymap));
  });

  afterEach(async () => {
    disposables.dispose();
    lumine.config.set("open-external.showTreeViewContextMenu", previousExternalContextMenu);
    await lumine.packages.deactivatePackage("open-external");
    await tree.destroy();
    tree.element.remove();
  });

  const template = (element) => lumine.contextMenu.templateForElement(element);
  const openingLabels = (element) => {
    const items = template(element);
    const firstSeparator = items.findIndex((item) => item.type === "separator");
    return (firstSeparator < 0 ? items : items.slice(0, firstSeparator)).map((item) => item.label);
  };

  const expectOpeningHint = (element) => {
    const item = template(element)[0];
    assert.equal(item.command, "tree-view:open-selected-entry");
    const [binding] = lumine.keymaps.findKeyBindings({ command: item.command, target: element });
    assert.equal(binding?.selector, ".tree-view");
    assert.equal(binding?.keystrokes, "enter");
    assert.equal(item.keyBindingLabel, humanizeKeystroke("enter"));
  };

  const expectNoWindowRows = (element) => {
    const items = template(element);
    for (const label of ["Open in New Window", "Open in Detached Window", "Open in This Window"])
      assert.equal(
        items.some((item) => item.label === label),
        false,
      );
  };

  it("groups file opening first without window actions and shows the Enter hint", () => {
    assert.deepEqual(openingLabels(file), ["Open", "Open…", "Open Externally", "Show in Folder"]);
    assert.equal(
      template(file).find((item) => item.label === "Open…").command,
      "launcher:open-resource",
    );
    expectOpeningHint(file);
    expectNoWindowRows(file);
  });

  it("offers Launcher on folders alongside the appropriate expansion action", () => {
    assert.deepEqual(openingLabels(folder), [
      "Expand",
      "Open…",
      "Open Externally",
      "Show in Folder",
    ]);
    expectOpeningHint(folder);
    expectNoWindowRows(folder);
    folder.classList.replace("collapsed", "expanded");
    assert.deepEqual(openingLabels(folder), [
      "Collapse",
      "Open…",
      "Open Externally",
      "Show in Folder",
    ]);
    expectOpeningHint(folder);
  });

  it("offers Launcher for virtual entries and omits it from a multiple selection", () => {
    file.classList.add("tree-view-special-entry");
    tree.list.classList.add("special-select");
    assert.deepEqual(openingLabels(file), ["Open", "Open…", "Open Externally", "Show in Folder"]);
    expectNoWindowRows(file);
    tree.showMultiSelectMenu();
    assert.deepEqual(openingLabels(file), ["Open Externally", "Show in Folder"]);
    assert.equal(
      template(file).some((item) => item.command === "launcher:open-resource"),
      false,
    );
  });

  it("derives a single separator even when external contributions disappear", () => {
    lumine.config.set("open-external.showTreeViewContextMenu", false);
    const items = template(file);
    assert.deepEqual(openingLabels(file), ["Open", "Open…"]);
    assert.equal(items[2].type, "separator");
    assert.notEqual(items[3].type, "separator");
    assert.notEqual(items.at(-1).type, "separator");
  });
});
