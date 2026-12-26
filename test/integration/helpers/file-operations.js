const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function createRoot(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
}

function removeRoot(root) {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function sourceFile(root, contents = "source") {
  const sourcePath = path.join(root, "source.txt");
  fs.writeFileSync(sourcePath, contents);
  return { sourcePath, destinationPath: path.join(root, "destination.txt") };
}

function sourceDirectory(root, files = { "file.txt": "source" }) {
  const sourcePath = path.join(root, "source");
  fs.mkdirSync(sourcePath);
  for (const [name, contents] of Object.entries(files))
    fs.writeFileSync(path.join(sourcePath, name), contents);
  return { sourcePath, destinationPath: path.join(root, "destination") };
}

// A merge has two distinct operations. One child joins an existing folder
// and the other keeps its whole subtree in a single rename.
function createMerge(sourcePath, destinationPath) {
  const sourceChildPath = path.join(sourcePath, "existing", "child.txt");
  const destinationChildPath = path.join(destinationPath, "existing", "child.txt");
  const sourceSubtreePath = path.join(sourcePath, "subtree");
  const destinationSubtreePath = path.join(destinationPath, "subtree");
  fs.mkdirSync(path.dirname(sourceChildPath), { recursive: true });
  fs.mkdirSync(path.dirname(destinationChildPath), { recursive: true });
  fs.mkdirSync(sourceSubtreePath);
  fs.writeFileSync(sourceChildPath, "child");
  fs.writeFileSync(path.join(sourceSubtreePath, "nested.txt"), "nested");
  return { sourceChildPath, destinationChildPath, sourceSubtreePath, destinationSubtreePath };
}

module.exports = { createRoot, removeRoot, sourceFile, sourceDirectory, createMerge };
