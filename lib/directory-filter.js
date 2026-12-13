const { repoForPath } = require("./helpers");

// Capture the directory policy once so an asynchronous scan never mixes
// settings from before and after a configuration change.
module.exports = function createDirectoryFilter(directoryPath, ignoredNames) {
  const hideNames = lumine.config.get("tree-view.hideIgnoredNames");
  const repository = lumine.config.get("tree-view.hideVcsIgnoredFiles")
    ? repoForPath(directoryPath)
    : null;
  return (fullPath, moveStatus) => {
    const ignored =
      repository &&
      (moveStatus ? moveStatus.status === "ignored" : repository.isPathIgnoredCached(fullPath));
    return Boolean(ignored || (hideNames && ignoredNames.matches(fullPath)));
  };
};
