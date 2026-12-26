const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("lumine");

describe("Tree View project picker service", () => {
  let previousPaths, leases;

  beforeEach(async () => {
    leases = [];
    previousPaths = lumine.project.getPaths();
    await lumine.packages.deactivatePackage("project-list");
    await lumine.packages.deactivatePackage("tree-view");
    lumine.project.setPaths([]);
    globalThis.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("tree-view");
    await lumine.workspace.discardEditorWindows();
    lumine.project.setPaths(previousPaths);
  });

  it("opens through a substitute provider in the button's own window until the edge is removed", async (t) => {
    const { mainModule } = await lumine.packages.activatePackage("tree-view");
    const view = mainModule.getTreeViewInstance().addProjectsView;
    const button = view.listProjectsButton;
    assert.equal(lumine.packages.isPackageActive("project-list"), false);
    assert.equal(button.style.display, "none");
    assert.ok(!view.getNavigableElements().includes(button));

    const openPicker = t.mock.fn(async () => {});
    const projectState = {
      getCurrentProject: () => null,
      onDidChangeCurrentProject: () => new Disposable(),
    };
    const hub = lumine.packages.serviceHub;
    const pickerLease = hub.provide("project-list", "1.0.0", {
      ...projectState,
      openPicker,
    });
    leases.push(pickerLease, hub.provide("project-list", "1.0.0", projectState));

    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    extra.getDocument().body.appendChild(view.element);
    const getFocusedWindowResult = workspace.getMainWindow();
    t.mock.method(workspace, "getFocusedWindow", () => getFocusedWindowResult);
    assert.ok(view.getNavigableElements().includes(button));
    assert.equal(button.style.display, "");
    button.click();
    assert.deepEqual(
      openPicker.mock.calls.map((call) => call.arguments),
      [[extra]],
    );

    button.classList.add("selected");
    pickerLease.dispose();
    assert.ok(!view.getNavigableElements().includes(button));
    assert.equal(button.style.display, "none");
    assert.equal(button.classList.contains("selected"), false);
    button.click();
    assert.equal(openPicker.mock.callCount(), 1);
    assert.equal(lumine.packages.isPackageActive("project-list"), false);
  });
});
