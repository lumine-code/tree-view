const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("TreeView row model and sticky headers", () => {
  function styledTree(t) {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "../..", "styles", "main.css"),
    );
    const tree = document.createElement("div");
    tree.classList.add("tree-view");
    t.after(() => {
      tree.remove();
      stylesheet.dispose();
    });
    return tree;
  }

  it("paints opaque tree backgrounds on the scrollport without accumulating alpha", (t) => {
    const tree = styledTree(t);
    const viewport = document.createElement("div");
    viewport.className = "tree-view-viewport";
    const scroller = document.createElement("div");
    scroller.className = "tree-view-scroller";
    const list = document.createElement("ol");
    list.className = "tree-view-root";
    scroller.append(list);
    viewport.append(scroller);
    tree.append(viewport);
    globalThis.attachToDOM(tree);

    // Relative colors and literal RGB colors have different CSS serializations.
    const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    function pixel(element) {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = getComputedStyle(element).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data];
    }

    for (const [color, alpha] of [
      ["#eaeaeb", 255],
      ["rgb(24 25 26)", 255],
      ["rgb(60 80 90 / 80%)", 204],
      ["transparent", 0],
    ]) {
      tree.style.setProperty("--tree-view-background-color", color);
      const panel = pixel(tree);
      assert.equal(panel[3], alpha, color);
      const expected = alpha === 255 ? panel : [0, 0, 0, 0];
      assert.deepEqual(pixel(scroller), expected, color);
      assert.deepEqual(pixel(list), expected, color);
    }
  });

  it("keeps scrolling and sticky paint in separate surfaces", (t) => {
    const tree = styledTree(t);
    tree.tabIndex = -1;
    tree.style.cssText = `
      --tree-view-background-color: rgb(242, 242, 242);
      --tree-view-sticky-background: rgb(242, 242, 242);
      --background-color-selected: rgb(220, 225, 235);
      --tree-view-selection-background-color: rgb(90, 138, 233);
      --ui-row-height: 24px;
      --ui-tab-height: 32px;
      --ui-unit: 12px;
      --ui-spacing: 8px;
      --ui-icon-spacing: 5px;
      --ui-disclosure-size: 12px;
      --base-border-color: rgb(180, 180, 180);
      --text-color-faded: rgb(100, 100, 100);
      --tree-view-row-inset: 4px;
      --tree-view-row-border-radius: 6px;
    `;

    const indentGuides = (depth) => {
      const guides = document.createElement("span");
      guides.classList.add("tree-view-indent-guides");
      for (let index = 0; index < depth; index++) {
        const guide = document.createElement("span");
        guide.classList.add("tree-view-indent-guide");
        guides.appendChild(guide);
      }
      return guides;
    };

    const disclosure = (depth, root = false) => {
      const element = document.createElement("span");
      element.classList.add("tree-view-disclosure");
      element.style.setProperty("--tree-view-disclosure-depth", Math.max(depth - 1, 0));
      if (root) element.classList.add("tree-view-root-disclosure");
      return element;
    };

    const viewport = document.createElement("div");
    viewport.classList.add("tree-view-viewport");
    const scroller = document.createElement("div");
    scroller.classList.add("tree-view-scroller");
    const list = document.createElement("ol");
    list.classList.add("tree-view-root", "list-tree");
    const file = document.createElement("li");
    file.classList.add("file", "entry", "list-item", "tree-view-row", "selected");
    file.style.setProperty("--tree-view-depth", "1");
    const fileGuides = indentGuides(1);
    const fileName = document.createElement("span");
    fileName.classList.add("name");
    fileName.textContent = "styles.css";
    file.append(fileGuides, fileName);

    const directory = document.createElement("li");
    directory.classList.add("directory", "entry", "list-nested-item", "tree-view-row", "expanded");
    directory.style.setProperty("--tree-view-depth", "1");
    const directoryGuides = indentGuides(1);
    const directoryDisclosure = disclosure(1);
    const directoryRow = document.createElement("div");
    directoryRow.classList.add("header", "list-item");
    const directoryName = document.createElement("span");
    directoryName.classList.add("name");
    directoryName.textContent = "Source";
    directoryRow.append(directoryName);
    directory.append(directoryGuides, directoryDisclosure, directoryRow);

    const root = document.createElement("li");
    root.classList.add(
      "directory",
      "entry",
      "list-nested-item",
      "tree-view-row",
      "project-root",
      "expanded",
      "selected",
    );
    root.style.setProperty("--tree-view-depth", "0");
    const rootGuides = indentGuides(0);
    const rootDisclosure = disclosure(0, true);
    const rootHeader = document.createElement("div");
    rootHeader.classList.add("header", "list-item", "project-root-header");
    const rootName = document.createElement("span");
    rootName.classList.add("name");
    rootName.textContent = "project";
    rootHeader.append(rootName);
    root.append(rootGuides, rootDisclosure, rootHeader);

    list.append(root, file, directory);
    scroller.appendChild(list);

    const stickyLayer = document.createElement("div");
    stickyLayer.classList.add("tree-view-sticky-header-layer");
    const stickyList = document.createElement("ol");
    stickyList.classList.add("tree-view-sticky-header-list", "list-tree");
    stickyList.style.height = "24px";
    const stickyRootEntry = document.createElement("li");
    stickyRootEntry.classList.add(
      "tree-view-sticky-header",
      "directory",
      "list-nested-item",
      "expanded",
    );
    stickyRootEntry.style.setProperty("--tree-view-depth", "0");
    const stickyRootGuides = indentGuides(0);
    const stickyRootDisclosure = disclosure(0, true);
    const stickyRootRow = document.createElement("div");
    stickyRootRow.classList.add("tree-view-sticky-header-row", "header", "list-item");
    const stickyRootName = document.createElement("span");
    stickyRootName.classList.add("name");
    stickyRootName.textContent = "project";
    stickyRootRow.append(stickyRootName);
    stickyRootEntry.append(stickyRootGuides, stickyRootDisclosure, stickyRootRow);
    const stickyEntry = document.createElement("li");
    stickyEntry.classList.add(
      "tree-view-sticky-header",
      "directory",
      "list-nested-item",
      "selected",
    );
    stickyEntry.style.setProperty("--tree-view-depth", "1");
    const stickyGuides = indentGuides(1);
    const stickyDisclosure = disclosure(1);
    const stickyRow = document.createElement("div");
    stickyRow.classList.add("tree-view-sticky-header-row", "header", "list-item");
    const stickyName = document.createElement("span");
    stickyName.classList.add("name");
    stickyName.textContent = "Source";
    stickyRow.append(stickyName);
    stickyEntry.append(stickyGuides, stickyDisclosure, stickyRow);
    stickyList.append(stickyRootEntry, stickyEntry);
    stickyLayer.appendChild(stickyList);
    viewport.append(scroller, stickyLayer);
    tree.appendChild(viewport);
    globalThis.attachToDOM(tree);

    assert.equal(getComputedStyle(tree).overflow, "hidden");
    assert.equal(getComputedStyle(scroller).overflow, "auto");
    assert.equal(getComputedStyle(file).marginLeft, "0px");
    assert.equal(getComputedStyle(fileName).position, "relative");
    assert.equal(getComputedStyle(file, "::before").backgroundColor, "rgb(220, 225, 235)");
    assert.equal(getComputedStyle(stickyLayer).position, "absolute");
    assert.equal(getComputedStyle(stickyLayer).height, "0px");
    assert.equal(getComputedStyle(stickyList).overflow, "hidden");
    assert.equal(getComputedStyle(stickyList).contain, "paint");
    assert.equal(getComputedStyle(stickyList).transform, "none");
    assert.equal(getComputedStyle(stickyList).backgroundColor, "rgb(242, 242, 242)");
    assert.equal(getComputedStyle(stickyList).borderBottomWidth, "1px");
    assert.ok(getComputedStyle(stickyList).backgroundImage.includes("rgb(180, 180, 180)"));
    assert.equal(getComputedStyle(stickyList).backgroundSize, "calc(100% - 8px) 1px");
    assert.equal(stickyList.getBoundingClientRect().height, 24);
    assert.equal(getComputedStyle(stickyRow).backgroundColor, "rgb(220, 225, 235)");
    assert.equal(getComputedStyle(stickyGuides).display, "flex");
    const directoryRowStyle = getComputedStyle(directoryRow);
    const directoryDisclosureLeft = directoryDisclosure.getBoundingClientRect().left;
    const stickyDisclosureLeft = stickyDisclosure.getBoundingClientRect().left;
    // The indent lives on the row `li` as padding, not on the header — the
    // header itself starts at the li's content edge.
    assert.equal(getComputedStyle(directory).paddingLeft, "43px");
    assert.equal(directoryRowStyle.marginLeft, "0px");
    assert.equal(getComputedStyle(rootHeader).paddingLeft, "0px");
    assert.equal(getComputedStyle(rootDisclosure).left, "5px");
    assert.equal(
      stickyRootName.getBoundingClientRect().left,
      rootName.getBoundingClientRect().left,
    );
    assert.equal(stickyDisclosureLeft, directoryDisclosureLeft);
    assert.equal(
      stickyName.getBoundingClientRect().left,
      directoryName.getBoundingClientRect().left,
    );
    assert.equal(rootGuides.children.length, 0);
    assert.equal(directoryGuides.children.length, 1);
    assert.equal(stickyGuides.children.length, 1);
    assert.equal(getComputedStyle(directoryGuides).left, "26px");
    assert.equal(getComputedStyle(directoryGuides.firstElementChild).width, "21px");
    assert.equal(getComputedStyle(directoryGuides.firstElementChild).borderLeftWidth, "0px");
    assert.notEqual(getComputedStyle(directoryGuides.firstElementChild).backgroundImage, "none");
    assert.equal(getComputedStyle(stickyGuides.firstElementChild).borderLeftWidth, "0px");
    assert.notEqual(getComputedStyle(stickyGuides.firstElementChild).backgroundImage, "none");
    assert.equal(fileName.getBoundingClientRect().left, directoryName.getBoundingClientRect().left);
    assert.equal(
      directoryName.getBoundingClientRect().left - rootName.getBoundingClientRect().left,
      21,
    );
    assert.equal(getComputedStyle(directoryDisclosure, "::after").content, '""');
    assert.equal(getComputedStyle(directoryDisclosure, "::before").height, "1px");
    assert.equal(
      getComputedStyle(directoryDisclosure, "::before").backgroundColor,
      "rgb(100, 100, 100)",
    );
    assert.equal(
      getComputedStyle(fileGuides.firstElementChild).borderLeftColor,
      "rgb(100, 100, 100)",
    );
    assert.equal(getComputedStyle(fileGuides).zIndex, "1");
    directory.classList.replace("expanded", "collapsed");
    assert.equal(getComputedStyle(directoryGuides.firstElementChild).borderLeftWidth, "0px");
    assert.notEqual(getComputedStyle(directoryGuides.firstElementChild).backgroundImage, "none");
    assert.equal(getComputedStyle(directoryDisclosure, "::after").content, "none");
    assert.equal(getComputedStyle(directoryDisclosure, "::before").height, "8px");
    assert.notEqual(getComputedStyle(directoryDisclosure, "::before").clipPath, "none");
    const expandedRootContent = getComputedStyle(rootDisclosure, "::before").content;
    assert.ok(getComputedStyle(rootDisclosure, "::before").fontFamily.includes("Octicons Regular"));
    root.classList.replace("expanded", "collapsed");
    assert.notEqual(getComputedStyle(rootDisclosure, "::before").content, expandedRootContent);

    tree.classList.add("tree-view-classic");
    assert.equal(getComputedStyle(directory).paddingLeft, "39px");
    assert.equal(getComputedStyle(directoryGuides).display, "none");
    assert.equal(getComputedStyle(fileGuides).display, "none");
    assert.equal(getComputedStyle(directoryDisclosure).left, "22px");
    assert.ok(
      getComputedStyle(directoryDisclosure, "::before").fontFamily.includes("Octicons Regular"),
    );
    assert.equal(
      getComputedStyle(directoryDisclosure, "::before").content,
      getComputedStyle(rootDisclosure, "::before").content,
    );
    assert.equal(getComputedStyle(directoryDisclosure, "::before").clipPath, "none");
    assert.equal(
      stickyRootName.getBoundingClientRect().left,
      rootName.getBoundingClientRect().left,
    );
    assert.equal(
      stickyName.getBoundingClientRect().left,
      directoryName.getBoundingClientRect().left,
    );
    assert.equal(
      directoryName.getBoundingClientRect().left - rootName.getBoundingClientRect().left,
      17,
    );
    const collapsedClassicContent = getComputedStyle(directoryDisclosure, "::before").content;
    directory.classList.replace("collapsed", "expanded");
    assert.notEqual(
      getComputedStyle(directoryDisclosure, "::before").content,
      collapsedClassicContent,
    );
    assert.equal(getComputedStyle(directoryDisclosure, "::after").content, "none");
    // The root header takes its height from --tree-view-root-header-height
    // (tab height here), not from the generic list line-height — the rule
    // reading the variable loses that fight without the :not(.project-root)
    // exclusion, and the variable is silently dead.
    assert.equal(getComputedStyle(rootHeader).lineHeight, "32px");
    assert.equal(rootHeader.getBoundingClientRect().height, 32);
    assert.equal(getComputedStyle(directoryRow).lineHeight, "24px");
    // The selection layer is as tall as the row it paints, whichever height
    // that row happens to be, because it takes it from the row rather than
    // restating it from a variable. The rule that named --ui-row-height used
    // to win the tie against the one naming --tree-view-root-header-height,
    // leaving a selected root's highlight 8px short of its own row.
    assert.equal(getComputedStyle(root, "::before").height, "32px");
    assert.equal(root.getBoundingClientRect().height, 32);
    assert.equal(getComputedStyle(file, "::before").height, "24px");
    assert.equal(file.getBoundingClientRect().height, 24);
    assert.equal(
      stickyName.getBoundingClientRect().top - stickyEntry.getBoundingClientRect().top,
      directoryName.getBoundingClientRect().top - directory.getBoundingClientRect().top,
    );
    assert.equal(
      stickyRow.getBoundingClientRect().height,
      directoryRow.getBoundingClientRect().height,
    );

    tree.focus();
    assert.equal(getComputedStyle(stickyRow).backgroundColor, "rgb(90, 138, 233)");
    assert.equal(
      getComputedStyle(fileGuides.firstElementChild).borderLeftColor,
      "rgb(100, 100, 100)",
    );
  });

  it("joins adjacent rounded selections into continuous areas", (t) => {
    const tree = styledTree(t);
    tree.style.cssText = `
      --tree-view-row-border-radius: 6px;
      --tree-view-row-inset: 4px;
      --ui-row-height: 24px;
    `;
    const list = document.createElement("ol");
    list.classList.add("tree-view-root", "list-tree");

    const row = (...classNames) => {
      const element = document.createElement("li");
      element.classList.add("entry", "tree-view-row", ...classNames);
      return element;
    };
    const first = row("selected");
    const middle = row("selected");
    const last = row("selected");
    const isolated = row("selected");
    const dragTarget = row("selected", "drag-over");
    const afterDragTarget = row("selected");
    list.append(first, middle, last, row(), isolated, row(), dragTarget, afterDragTarget);

    const stickyList = document.createElement("ol");
    stickyList.classList.add("tree-view-sticky-header-list", "list-tree");
    const sticky = () => {
      const entry = document.createElement("li");
      entry.classList.add("entry", "tree-view-sticky-header", "selected");
      const header = document.createElement("div");
      header.classList.add("tree-view-sticky-header-row");
      entry.appendChild(header);
      return { entry, header };
    };
    const firstSticky = sticky();
    const lastSticky = sticky();
    stickyList.append(firstSticky.entry, lastSticky.entry);
    tree.append(list, stickyList);
    globalThis.attachToDOM(tree);

    const selectionStyle = (entry) => getComputedStyle(entry, "::before");

    assert.equal(selectionStyle(first).borderTopLeftRadius, "6px");
    assert.equal(selectionStyle(first).borderBottomLeftRadius, "0px");
    assert.equal(selectionStyle(middle).borderTopLeftRadius, "0px");
    assert.equal(selectionStyle(middle).borderBottomLeftRadius, "0px");
    assert.equal(selectionStyle(last).borderTopLeftRadius, "0px");
    assert.equal(selectionStyle(last).borderBottomLeftRadius, "6px");
    assert.equal(selectionStyle(isolated).borderRadius, "6px");
    assert.equal(selectionStyle(dragTarget).borderRadius, "6px");
    assert.equal(selectionStyle(afterDragTarget).borderRadius, "6px");

    assert.equal(getComputedStyle(firstSticky.header).borderTopLeftRadius, "6px");
    assert.equal(getComputedStyle(firstSticky.header).borderBottomLeftRadius, "0px");
    assert.equal(getComputedStyle(lastSticky.header).borderTopLeftRadius, "0px");
    assert.equal(getComputedStyle(lastSticky.header).borderBottomLeftRadius, "6px");

    stickyList.classList.add("selection-continues-below");
    assert.equal(getComputedStyle(lastSticky.header).borderBottomLeftRadius, "0px");
    assert.equal(getComputedStyle(stickyList).borderBottomWidth, "1px");
  });

  // The list sizes itself, rather than script writing back the widest row it
  // measured: a row is `min-width: 100%` of the list, so a measured maximum
  // fed back into the list width can only ever grow.
  it("follows a long row's width back down when the row goes away", (t) => {
    const tree = styledTree(t);
    tree.style.cssText = `
      width: 200px;
      height: 300px;
      --ui-row-height: 24px;
      --ui-unit: 12px;
      --ui-spacing: 8px;
      --ui-icon-spacing: 5px;
      --ui-disclosure-size: 12px;
    `;

    const viewport = document.createElement("div");
    viewport.classList.add("tree-view-viewport");
    const scroller = document.createElement("div");
    scroller.classList.add("tree-view-scroller");
    const list = document.createElement("ol");
    list.classList.add("tree-view-root", "list-tree");

    function row(name) {
      const element = document.createElement("li");
      element.classList.add("file", "entry", "list-item", "tree-view-row");
      element.style.setProperty("--tree-view-depth", "0");
      const label = document.createElement("span");
      label.classList.add("name");
      label.textContent = name;
      element.appendChild(label);
      return element;
    }

    // A root section is its own list nested in the tree, and it no longer gets
    // a width written onto it either.
    const section = document.createElement("ol");
    section.classList.add("recent", "tree-view-special", "list-tree");
    const sectionRow = row("b.js");
    section.appendChild(sectionRow);

    const short = row("a.js");
    const long = row(`${"long-".repeat(20)}name.js`);
    list.append(section, short, long);
    scroller.appendChild(list);
    viewport.appendChild(scroller);
    tree.appendChild(viewport);
    globalThis.attachToDOM(tree);

    const available = scroller.clientWidth;
    const overflowing = list.getBoundingClientRect().width;
    assert.ok(overflowing > available);
    // Short rows still stretch across the whole scrollable width, so hover
    // and selection do not stop at the end of the name.
    assert.equal(short.getBoundingClientRect().width, overflowing);
    assert.equal(section.getBoundingClientRect().width, overflowing);
    assert.equal(sectionRow.getBoundingClientRect().width, overflowing);

    long.remove();

    assert.equal(list.getBoundingClientRect().width, available);
    assert.equal(short.getBoundingClientRect().width, available);
    assert.equal(sectionRow.getBoundingClientRect().width, available);
  });
});
