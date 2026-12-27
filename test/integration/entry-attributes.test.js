const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const TreeEntry = require("../../lib/rows/tree-entry");
const TreeRowView = require("../../lib/rows/tree-row-view");

// `data-name`/`data-path` are the anchor packages register per-file context
// menus on. They belong on the row, because a context menu is resolved by
// walking up from whatever was clicked — anything the inner `.name` span
// carries is unreachable unless the pointer is over the text itself.
describe("tree-view entry attributes", () => {
  const treeView = {
    selectedEntries: new Set(),
    expandTreeEntry() {},
    collapseTreeEntry() {},
    reloadTreeEntry() {},
  };
  let views;

  beforeEach(() => {
    views = [];
  });

  afterEach(() => {
    for (const view of views) view.destroy();
  });

  function item(name, entryPath, extra = {}) {
    return {
      name,
      path: entryPath,
      status: null,
      isPathEqual: (candidate) => candidate === entryPath,
      ...extra,
    };
  }

  function mount(kind, entryItem, { depth = 0, sticky = false, ...options } = {}) {
    const entry = new TreeEntry(treeView, { item: entryItem, kind, ...options });
    entry.depth = depth;
    entry.height = 24;
    const view = new TreeRowView(treeView, kind, { sticky });
    views.push(view);
    view.bind(entry);
    return view;
  }

  it("renders one always-visible indent guide per ancestor", () => {
    const view = mount("file", item("nested.js", path.join("/root", "src", "nested.js")), {
      depth: 2,
    });

    assert.equal(view.indentGuides.parentElement, view.element);
    assert.equal(view.indentGuides.getAttribute("aria-hidden"), "true");
    assert.equal(view.indentGuides.children.length, 2);
    assert.equal(
      Array.from(view.indentGuides.children).every((guide) =>
        guide.classList.contains("tree-view-indent-guide"),
      ),
      true,
    );

    view.entry.depth = 1;
    view.sync();
    assert.equal(view.indentGuides.children.length, 1);
  });

  it("renders a guide-integrated disclosure only for directories", () => {
    const fileView = mount("file", item("file.js", path.join("/root", "file.js")));
    const directoryView = mount("directory", item("src", path.join("/root", "src")), {
      depth: 2,
    });

    assert.equal(fileView.disclosure, null);
    assert.equal(directoryView.disclosure.parentElement, directoryView.element);
    assert.equal(directoryView.disclosure.classList.contains("tree-view-disclosure"), true);
    assert.equal(directoryView.disclosure.getAttribute("aria-hidden"), "true");
    assert.equal(
      directoryView.disclosure.style.getPropertyValue("--tree-view-disclosure-depth"),
      "1",
    );
    assert.equal(directoryView.header.firstElementChild, directoryView.name);
  });

  it("uses a dedicated disclosure slot at depth zero", () => {
    const view = mount("directory", item("root", "/root"));

    assert.equal(view.disclosure.classList.contains("tree-view-root-disclosure"), true);
    assert.equal(view.disclosure.style.getPropertyValue("--tree-view-disclosure-depth"), "0");
    assert.equal(view.disclosure.nextElementSibling, view.header);
  });

  describe("synchronizing a mounted row", () => {
    it("updates staged coloring in regular and sticky rows without changing the status kind", () => {
      for (const sticky of [false, true]) {
        const model = item("src", "/root/src", { status: "modified", staged: true });
        const view = mount("directory", model, { sticky });
        assert.ok(view.element.classList.contains("status-modified"));
        assert.ok(view.element.classList.contains("status-staged"));
        model.staged = false;
        view.sync();
        assert.ok(view.element.classList.contains("status-modified"));
        assert.ok(!view.element.classList.contains("status-staged"));
      }
    });

    it("leaves an unchanged row and its descendants untouched", () => {
      const view = mount("directory", item("src", "/root/src", { status: "modified" }), {
        depth: 2,
      });
      const observer = new MutationObserver(() => {});
      observer.observe(view.element, { attributes: true, childList: true, subtree: true });

      try {
        view.sync();
        view.entry.syncViews();

        assert.deepEqual(observer.takeRecords(), []);
      } finally {
        observer.disconnect();
      }
    });

    it("writes only the changed attributes on a staged directory and its pinned copy", () => {
      const model = item("src", "/root/src", { status: "modified", staged: true });
      const view = mount("directory", model, { depth: 2 });
      const sticky = new TreeRowView(treeView, "directory", { sticky: true });
      views.push(sticky);
      sticky.bind(view.entry);
      const observer = new MutationObserver(() => {});
      for (const row of [view, sticky])
        observer.observe(row.element, { attributes: true, childList: true, subtree: true });
      const changes = () => observer.takeRecords().map((record) => record.attributeName);
      try {
        treeView.selectedEntries.add(view.entry);
        view.entry.syncViews();
        assert.deepEqual(changes(), ["class", "aria-selected", "class", "aria-selected"]);
        model.staged = false;
        view.entry.syncViews();
        assert.deepEqual(changes(), ["class", "class"]);
        for (const row of [view, sticky]) {
          assert.ok(row.element.classList.contains("status-modified"));
          assert.ok(!row.element.classList.contains("status-staged"));
          assert.equal(row.element.getAttribute("aria-selected"), "true");
        }
      } finally {
        observer.disconnect();
        treeView.selectedEntries.delete(view.entry);
      }
    });

    it("updates each changed selection, status, depth and directory state", () => {
      const view = mount("directory", item("src", "/root/src", { status: "modified" }), {
        special: true,
      });
      const { entry, element } = view;

      treeView.selectedEntries.add(entry);
      entry.syncViews();
      assert.equal(element.classList.contains("selected"), true);
      assert.equal(element.getAttribute("aria-selected"), "true");

      entry.item.status = "added";
      entry.syncViews();
      assert.equal(element.classList.contains("status-modified"), false);
      assert.equal(element.classList.contains("status-added"), true);

      entry.depth = 2;
      entry.syncViews();
      assert.equal(view.indentGuides.childElementCount, 2);
      assert.equal(element.getAttribute("aria-level"), "3");
      assert.equal(view.disclosure.classList.contains("tree-view-root-disclosure"), false);
      assert.equal(view.disclosure.style.getPropertyValue("--tree-view-disclosure-depth"), "1");

      entry.isExpanded = true;
      entry.syncViews();
      assert.equal(element.classList.contains("expanded"), true);
      assert.equal(element.classList.contains("collapsed"), false);
      assert.equal(element.isExpanded, true);
      assert.equal(element.getAttribute("aria-expanded"), "true");

      entry.item.ignoredByName = true;
      entry.syncViews();
      assert.equal(element.classList.contains("ignored-name"), true);

      entry.exists = false;
      entry.syncViews();
      assert.equal(element.classList.contains("status-removed"), true);

      entry.special = false;
      entry.syncViews();
      assert.equal(element.classList.contains("status-removed"), false);
      entry.special = true;
      entry.syncViews();
      assert.equal(element.classList.contains("status-removed"), true);

      treeView.selectedEntries.delete(entry);
      entry.item.status = null;
      entry.depth = 0;
      entry.isExpanded = false;
      entry.item.ignoredByName = false;
      entry.exists = true;
      entry.syncViews();
      assert.equal(element.classList.contains("selected"), false);
      assert.equal(element.getAttribute("aria-selected"), "false");
      assert.equal(element.classList.contains("status-added"), false);
      assert.equal(view.indentGuides.childElementCount, 0);
      assert.equal(element.getAttribute("aria-level"), "1");
      assert.equal(element.classList.contains("expanded"), false);
      assert.equal(element.classList.contains("collapsed"), true);
      assert.equal(element.getAttribute("aria-expanded"), "false");
      assert.equal(element.classList.contains("ignored-name"), false);
      assert.equal(element.classList.contains("status-removed"), false);
    });

    it("restores owned DOM state while preserving a consumer's other classes", () => {
      const view = mount("directory", item("src", "/root/src", { status: "modified" }), {
        depth: 2,
      });
      const { element } = view;
      element.classList.add("consumer-marker", "status-added", "selected");
      element.setAttribute("role", "button");
      element.setAttribute("aria-level", "99");
      element.setAttribute("aria-selected", "true");
      element.setAttribute("aria-expanded", "true");
      element.isExpanded = true;
      view.sync();
      assert.equal(element.classList.contains("consumer-marker"), true);
      assert.equal(element.classList.contains("status-modified"), true);
      assert.equal(element.classList.contains("status-added"), false);
      assert.equal(element.classList.contains("selected"), false);
      assert.equal(element.getAttribute("role"), "treeitem");
      assert.equal(element.getAttribute("aria-level"), "3");
      assert.equal(element.getAttribute("aria-selected"), "false");
      assert.equal(element.getAttribute("aria-expanded"), "false");
      assert.equal(element.isExpanded, false);

      for (const [attribute, wrong, expected] of [
        ["role", "button", "treeitem"],
        ["aria-level", "99", "3"],
        ["aria-selected", "true", "false"],
        ["aria-expanded", "true", "false"],
      ]) {
        element.setAttribute(attribute, wrong);
        view.sync();
        assert.equal(element.getAttribute(attribute), expected);
      }
      element.isExpanded = true;
      view.sync();
      assert.equal(element.isExpanded, false);

      view.indentGuides.replaceChildren();
      view.sync();
      assert.equal(view.indentGuides.childElementCount, 2);

      view.disclosure.classList.add("tree-view-root-disclosure");
      view.sync();
      assert.equal(view.disclosure.classList.contains("tree-view-root-disclosure"), false);

      view.disclosure.style.setProperty("--tree-view-disclosure-depth", "99");
      view.sync();
      assert.equal(view.disclosure.style.getPropertyValue("--tree-view-disclosure-depth"), "1");
    });

    it("fully synchronizes a new entry with the same state when a view is rebound", () => {
      const view = mount("directory", item("src", "/root/src", { status: "modified" }), {
        depth: 2,
      });
      const previousEntry = view.entry;
      const entry = new TreeEntry(treeView, {
        kind: "directory",
        item: item("other", "/root/other", { status: "modified" }),
      });
      entry.depth = previousEntry.depth;
      entry.height = previousEntry.height;

      view.unbind();
      assert.equal(view.syncState, null);
      view.bind(entry);

      assert.equal(previousEntry.views.has(view), false);
      assert.equal(entry.views.has(view), true);
      assert.equal(view.header.dataset.path, "/root/other");
      assert.equal(view.element.classList.contains("collapsed"), true);
      assert.equal(view.element.classList.contains("status-modified"), true);
      assert.equal(view.element.getAttribute("aria-level"), "3");
      assert.equal(view.element.getAttribute("aria-expanded"), "false");
      assert.equal(view.indentGuides.childElementCount, 2);
    });
  });

  describe("a file row", () => {
    it("carries them on the `li`, not on the name span", () => {
      const filePath = path.join("/root", "README.md");
      const view = mount("file", item("README.md", filePath));

      assert.equal(view.element.dataset.name, "README.md");
      assert.equal(view.element.dataset.path, filePath);
      assert.equal(view.name.dataset.name, undefined);
      assert.equal(view.name.dataset.path, undefined);
    });

    it("reports the path without reading it back out of the DOM", () => {
      const filePath = path.join("/root", "README.md");
      const view = mount("file", item("README.md", filePath));
      view.name.remove();

      assert.equal(view.element.getPath(), filePath);
    });

    it("keeps the entry reachable from the mounted row", () => {
      const filePath = path.join("/root", "README.md");
      const view = mount("file", item("README.md", filePath), { depth: 2 });

      assert.equal(view.element.treeEntry, view.entry);
      assert.equal(view.element.getAttribute("aria-level"), "3");
    });

    it("marks an ignored name without replacing its Git status", () => {
      const filePath = path.join("/root", "debug.log");
      const view = mount(
        "file",
        item("debug.log", filePath, { ignoredByName: true, status: "modified" }),
      );

      assert.equal(view.element.classList.contains("ignored-name"), true);
      assert.equal(view.element.classList.contains("status-modified"), true);
    });
  });

  describe("a directory row", () => {
    it("carries them on the header, not on the `li` that wraps the children", () => {
      const directoryPath = path.join("/root", "src");
      const view = mount("directory", item("src", directoryPath));

      assert.equal(view.header.dataset.name, "src");
      assert.equal(view.header.dataset.path, directoryPath);
      // On the `li` they would also match right-clicks on every nested entry,
      // since the walk visits ancestors.
      assert.equal(view.element.dataset.name, undefined);
      assert.equal(view.element.dataset.path, undefined);
      assert.equal(view.name.dataset.name, undefined);
      assert.equal(view.name.dataset.path, undefined);
    });

    it("uses the joined name for a squashed directory", () => {
      const directoryPath = path.join("/root", "a", "b");
      const view = mount("directory", item("a", directoryPath, { squashedNames: ["a/", "b"] }));

      assert.equal(view.header.dataset.name, "a/b");
      assert.equal(view.header.dataset.path, directoryPath);
    });
  });

  describe("a special-root entry", () => {
    it("carries them on the `li`, as a regular file row does", () => {
      const filePath = path.join("/root", "notes.md");
      const view = mount("file", item("notes.md", filePath), {
        special: true,
        entryClassName: "recent-entry",
      });

      assert.equal(view.element.dataset.name, "notes.md");
      assert.equal(view.element.dataset.path, filePath);
      assert.equal(view.element.matches(".tree-view-special-entry.recent-entry"), true);
      // `is` names the kind, so a package matching `[is="tree-view-file"]`
      // reaches a pinned file the same way it reaches a project one.
      assert.equal(view.element.getAttribute("is"), "tree-view-file");
      assert.equal(view.name.dataset.name, undefined);
      assert.equal(view.name.dataset.path, undefined);
    });

    it("renders a special directory as an expandable directory row", () => {
      const view = mount("directory", item("notes", path.join("/root", "notes")), {
        special: true,
        entryClassName: "recent-entry",
      });

      assert.equal(view.element.matches(".directory.list-nested-item"), true);
      assert.equal(view.element.matches(".tree-view-special-entry.recent-entry"), true);
      assert.equal(view.element.getAttribute("is"), "tree-view-directory");
      assert.equal(view.element.getAttribute("aria-expanded"), "false");
    });

    it("puts the section class on a row inside an expanded pinned folder", () => {
      const view = mount("file", item("inner.js", path.join("/root", "notes", "inner.js")), {
        entryClassName: "recent-entry",
      });

      // Not pinned itself, so it is an ordinary entry that happens to render
      // inside the section — it renames and deletes like any other row.
      assert.equal(view.element.matches(".recent-entry"), true);
      assert.equal(view.element.matches(".tree-view-special-entry"), false);
    });
  });
});
