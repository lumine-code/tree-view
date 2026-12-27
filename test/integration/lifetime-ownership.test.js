const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Tree View native lifetime and service ownership", () => {
  let main, hub, leases, directory, trees, teardowns;
  const drain = () => new Promise((resolve) => setTimeout(resolve, 100));
  beforeEach(async (t) => {
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    await lumine.packages.deactivatePackage("tree-view");
    if (lumine.packages.getLoadedPackage("tree-view"))
      await lumine.packages.unloadPackage("tree-view");
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tree-owned-lifetime-")));
    for (const name of ["first", "second"]) fs.mkdirSync(path.join(directory, name));
    leases = [];
    trees = [];
    teardowns = [];
    lumine.project.setPaths([]);
    main = (await lumine.packages.activatePackage("tree-view")).mainModule;
    hub = new lumine.packages.serviceHub.constructor();
    globalThis.attachToDOM(lumine.workspace.getElement());
  });
  afterEach(async () => {
    leases.forEach((lease) => lease.dispose());
    await lumine.packages.deactivatePackage("tree-view");
    await Promise.allSettled(teardowns);
    // A red original may allocate roots after its view was already destroyed.
    for (const tree of trees) for (const root of tree.roots) root.directory.destroy();
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync(os.tmpdir()), directory);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe owned Tree View cleanup");
    fs.rmSync(directory, { recursive: true, force: true });
  });
  function tree() {
    const view = main.getTreeViewInstance();
    trees.push(view);
    return view;
  }
  function consume(service, method) {
    const lease = hub.consume(service, "^1.0.0", (payload, delivery) =>
      main[method](payload, delivery),
    );
    leases.push(lease);
    return lease;
  }
  const services = [
    ["project-list", "consumeProjectList", "projectList"],
    ["recent-list", "consumeRecentList", "recentList"],
    ["busy-signal", "consumeBusySignal", "busySignal"],
    ["launcher", "consumeLauncher", "launcher"],
    ["open-external", "consumeOpenExternal", "openExternal"],
  ];
  for (const [service, method, field] of services) {
    it(`retains the shared ${service} payload when one native connection retires`, () => {
      const view = tree();
      const payload = { toggle() {}, create() {}, openPicker() {} };
      const first = consume(service, method);
      consume(service, method);
      leases.push(hub.provide(service, "1.0.0", payload));
      assert.equal(main[field], payload);
      assert.equal(view[field], payload);
      first.dispose();
      assert.equal(main[field], payload);
      assert.equal(view[field], payload);
    });

    it(`restores the previous ${service} connection and retires manual leases with the package`, async () => {
      const view = tree();
      const first = { toggle() {}, create() {}, openPicker() {} };
      const second = { ...first };
      const old = main[method](first);
      leases.push(old);
      const newest = main[method](second);
      leases.push(newest);
      assert.equal(view[field], second);
      newest.dispose();
      assert.equal(main[field], first);
      assert.equal(view[field], first);
      await lumine.packages.deactivatePackage("tree-view");
      assert.equal(main[field], null);
      main = (await lumine.packages.activatePackage("tree-view")).mainModule;
      leases.push(main[method](first));
      const replacement = tree();
      old.dispose();
      assert.equal(main[field], first);
      assert.equal(replacement[field], first);
    });
  }

  for (const [service, method, field] of services.filter(([name]) =>
    ["launcher", "open-external", "busy-signal"].includes(name),
  )) {
    it(`skips ${service} while another consumer is still retiring it`, () => {
      const view = tree();
      const previous = {};
      const latest = {};
      let observed;
      leases.push(
        hub.consume(service, "^1", (value) => ({
          dispose() {
            if (value === latest) observed = view[field];
          },
        })),
      );
      consume(service, method);
      leases.push(hub.provide(service, "1.0.0", previous));
      const replacement = hub.provide(service, "1.0.0", latest);
      assert.equal(view[field], latest);
      replacement.dispose();
      assert.equal(observed, previous);
    });
  }

  it("retires project refreshes with the view and permits a fresh live dock view", async (t) => {
    lumine.project.setPaths([path.join(directory, "first")]);
    const view = tree();
    await view.show();
    const refresh = t.mock.method(view, "updateRoots");
    const allocate = t.mock.method(view, "createDirectoryTreeEntry");
    lumine.project.setPaths([path.join(directory, "second")]);
    await Promise.resolve();
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(allocate.mock.callCount(), 1);
    assert.deepEqual(
      view.roots.map((root) => root.getPath()),
      [path.join(directory, "second")],
    );
    await lumine.workspace.paneForItem(view).destroyItem(view);
    refresh.mock.resetCalls();
    allocate.mock.resetCalls();
    lumine.project.setPaths([path.join(directory, "first")]);
    await drain();
    assert.equal(refresh.mock.callCount(), 0);
    assert.equal(allocate.mock.callCount(), 0);
    assert.equal(main.treeView, null);
    lumine.commands.dispatch(lumine.workspace.getElement(), "tree-view:toggle-focus");
    const replacement = main.treeView;
    trees.push(replacement);
    assert.notEqual(replacement, view);
    assert.deepEqual(
      replacement.roots.map((root) => root.getPath()),
      [path.join(directory, "first")],
    );
    await replacement.show();
    assert.notEqual(lumine.workspace.paneForItem(replacement), undefined);
  });

  it("ignores the retired folder picker result and accepts a live picker result", async (t) => {
    const pending = [];
    t.mock.method(
      lumine.window,
      "pickFolder",
      () => new Promise((resolve) => pending.push(resolve)),
    );
    const view = tree();
    await view.show();
    view.addProjectsView.addProjectsButton.click();
    assert.equal(pending.length, 1);
    await lumine.workspace.paneForItem(view).destroyItem(view);
    pending.shift()([path.join(directory, "first")]);
    await drain();
    assert.deepEqual(lumine.project.getPaths(), []);
    lumine.project.setPaths([]);
    const replacement = tree();
    await replacement.show();
    replacement.addProjectsView.addProjectsButton.click();
    pending.shift()([path.join(directory, "second")]);
    await drain();
    assert.deepEqual(lumine.project.getPaths(), [path.join(directory, "second")]);
    assert.equal(replacement.roots[0].getPath(), path.join(directory, "second"));
  });

  it("preserves a new bootstrap reached through actual busy-provider disposal", async () => {
    const busy = (
      await lumine.packages.activatePackage("busy-signal")
    ).mainModule.provideBusySignal();
    const view = tree();
    const provider = busy.create();
    view.operationStatusView.busyProvider = provider;
    const payload = { toggle() {} };
    let replacement;
    leases.push(
      provider.onDidDispose(() => {
        view.destroy();
        main.initialize();
        main.activate();
        leases.push(main.consumeRecentList(payload));
        replacement = tree();
      }),
    );
    let settled = false;
    const teardown = main.deactivate().then(() => (settled = true));
    teardowns.push(teardown);
    await Promise.race([teardown, drain()]);
    assert.equal(settled, true);
    assert.notEqual(replacement, undefined);
    assert.equal(main.treeView, replacement);
    assert.notEqual(replacement.destroyed, true);
    assert.equal(main.recentList, payload);
    assert.equal(replacement.recentList, payload);
    assert.equal(main.serviceConnections?.get("recentList")?.size, 1);
    await replacement.show();
    assert.notEqual(lumine.workspace.paneForItem(replacement), undefined);
  });

  it("retires its default dock registration without affecting a later activation", async (t) => {
    await lumine.packages.deactivatePackage("tree-view");
    const registrations = [];
    const register = lumine.workspace.addDefaultDockItem;
    t.mock.method(lumine.workspace, "addDefaultDockItem", function (createItem) {
      const registration = register.call(this, createItem);
      t.mock.method(registration, "dispose");
      registrations.push({ createItem, registration });
      return registration;
    });
    main = (await lumine.packages.activatePackage("tree-view")).mainModule;
    assert.ok(!main.treeView);
    assert.equal(registrations.length, 1);

    await lumine.packages.deactivatePackage("tree-view");

    const retired = registrations[0].registration;
    assert.ok(retired.dispose.mock.callCount() > 0);
    assert.equal(main.treeView, null);

    main = (await lumine.packages.activatePackage("tree-view")).mainModule;
    const current = registrations[1];
    const replacement = current.createItem();
    trees.push(replacement);
    assert.equal(main.treeView, replacement);
    assert.equal(replacement.getDefaultVisibility(), "project-or-empty");

    retired.dispose();

    assert.equal(current.registration.dispose.mock.callCount(), 0);
    assert.notEqual(replacement.destroyed, true);
    await replacement.show();
    assert.notEqual(lumine.workspace.paneForItem(replacement), undefined);
  });
});
