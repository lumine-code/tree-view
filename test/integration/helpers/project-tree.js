const { beforeEach, afterEach } = require("node:test");
const path = require("node:path");
const TreeView = require("../../../lib/tree-view");

// Every case starts in the package checkout and releases the tree before
// the editor restores its own project and file watchers.
module.exports = function useProjectTree() {
  let originalPaths;
  let tree;
  beforeEach(() => {
    originalPaths = lumine.project.getPaths();
    lumine.project.setPaths([path.resolve(__dirname, "../../..")]);
  });
  afterEach(async () => {
    try {
      await tree?.destroy();
    } finally {
      tree = undefined;
      lumine.project.setPaths(originalPaths);
    }
  });
  return function createTree(state = {}) {
    tree = new TreeView(state);
    return tree;
  };
};
