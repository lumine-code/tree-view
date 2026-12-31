const path = require("path");

module.exports = class IgnoredNames {
  constructor(rootPath = null) {
    this.rootPath = rootPath;
    this.matcher = lumine.project.compileIgnoredNames();
  }

  matches(filePath, parentPath) {
    let relativePath;
    if (this.rootPath) {
      // The listing already knows the parent of each child. At the project
      // root the basename is the whole relative path, even for an anchored
      // pattern. Keep the ancestry for files in a nested or squashed folder.
      relativePath =
        parentPath === this.rootPath
          ? path.basename(filePath)
          : path.relative(this.rootPath, filePath);
    } else {
      [, relativePath] = lumine.project.relativizePath(filePath);
    }
    return relativePath ? this.matcher.matches(relativePath) : false;
  }
};
