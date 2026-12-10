const { Disposable } = require("lumine");

describe("Tree View project picker service", () => {
  let previousPaths, leases;

  beforeEach(async () => {
    jasmine.useRealClock();
    leases = [];
    previousPaths = lumine.project.getPaths();
    await lumine.packages.deactivatePackage("project-list");
    await lumine.packages.deactivatePackage("tree-view");
    lumine.project.setPaths([]);
    jasmine.attachToDOM(lumine.workspace.getElement());
  });

  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("tree-view");
    await lumine.workspace.discardEditorWindows();
    lumine.project.setPaths(previousPaths);
  });

  it("opens through a substitute provider in the button's own window until the edge is removed", async () => {
    const { mainModule } = await lumine.packages.activatePackage("tree-view");
    const view = mainModule.getTreeViewInstance().addProjectsView;
    const button = view.listProjectsButton;
    expect(lumine.packages.isPackageActive("project-list")).toBe(false);
    expect(button.style.display).toBe("none");
    expect(view.getNavigableElements()).not.toContain(button);

    const openPicker = jasmine.createSpy("open project picker").and.resolveTo();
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
    spyOn(workspace, "getFocusedWindow").and.returnValue(workspace.getMainWindow());
    expect(view.getNavigableElements()).toContain(button);
    expect(button.style.display).toBe("");
    button.click();
    expect(openPicker).toHaveBeenCalledOnceWith(extra);

    button.classList.add("selected");
    pickerLease.dispose();
    expect(view.getNavigableElements()).not.toContain(button);
    expect(button.style.display).toBe("none");
    expect(button.classList.contains("selected")).toBe(false);
    button.click();
    expect(openPicker).toHaveBeenCalledTimes(1);
    expect(lumine.packages.isPackageActive("project-list")).toBe(false);
  });
});
