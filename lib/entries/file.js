const fs = require("../operations/fs-compat");
const { Emitter } = require("lumine");
const { repoForPath } = require("../helpers");
const repositoryStatusObserver = require("../status/repository-status-observer");
const bufferStatusObserver = require("../status/buffer-status-observer");

module.exports = class File {
  #status = null;
  #staged = false;

  constructor({
    name,
    fullPath,
    symlink,
    ignoredByName = false,
    useSyncFS,
    stats,
    realPath,
    deferStatus = false,
  }) {
    this.name = name;
    this.symlink = symlink;
    this.ignoredByName = ignoredByName;
    this.stats = stats;
    this.destroyed = false;
    this.emitter = null;

    this.path = fullPath;
    this.realPath = realPath ?? this.path;

    // Keep every path available for moves and changes of repository. In a
    // wide listing only the inspected rows need their own buffer listener
    // and a full Git summary. The directory already tracks dirty buffers.
    this.bufferStatusRegistration = null;
    this.repositoryStatusRegistration = repositoryStatusObserver.observe(this, {
      onSnapshot: (repository) => {
        if (this.bufferStatusRegistration) this.updateStatus(repository);
      },
    });
    if (!deferStatus) {
      try {
        this.observeStatus(this.repositoryStatusRegistration.repository);
      } catch (error) {
        this.repositoryStatusRegistration.dispose();
        throw error;
      }
    }

    // The async directory reader already resolved the parent and any symlink.
    if (realPath != null) return;

    if (useSyncFS) {
      this.realPath = fs.realpathSync(this.path);
    } else {
      fs.realpath(this.path, (error, realPath) => {
        if (this.destroyed) return;
        if (error) {
          // Resolving the real path is best-effort; keep the original path and
          // carry on rather than dropping the entry. A missing path is an
          // expected race with watcher-driven moves and removals.
          if (!fs.isMissingPathError(error)) {
            console.warn(
              `tree-view: could not resolve real path for ${this.path}: ${error.message}`,
            );
          }
          return;
        }
        if (realPath && realPath !== this.path) {
          this.realPath = realPath;
          this.updateStatus();
        }
      });
    }
  }

  destroy() {
    this.destroyed = true;
    this.repositoryStatusRegistration.dispose();
    this.bufferStatusRegistration?.dispose();
    this.emitter?.emit("did-destroy");
  }

  onDidDestroy(callback) {
    this.observeStatus();
    return (this.emitter ??= new Emitter()).on("did-destroy", callback);
  }

  get statusDeferred() {
    return this.bufferStatusRegistration == null;
  }

  get status() {
    this.observeStatus();
    return this.#status;
  }

  get staged() {
    this.observeStatus();
    return this.#staged;
  }

  observeStatus(repository) {
    if (this.destroyed || this.bufferStatusRegistration) return;
    this.bufferStatusRegistration = bufferStatusObserver.observe(this, () => this.updateStatus());
    try {
      this.updateStatus(repository);
    } catch (error) {
      this.bufferStatusRegistration.dispose();
      this.bufferStatusRegistration = null;
      throw error;
    }
  }

  onDidStatusChange(callback) {
    this.observeStatus();
    return (this.emitter ??= new Emitter()).on("did-status-change", callback);
  }

  // Update the status property of this file using the repo.
  updateStatus(repo = repoForPath(this.path)) {
    const summary =
      this.repositoryStatusRegistration?.moveStatus ??
      lumine.repositories.getBufferStatusSummary(this.path, {
        repository: repo,
        fileState: bufferStatusObserver.isModified(this.path) ? "modified" : "unmodified",
      });
    const newStatus = summary?.status ?? null;
    const staged = Boolean(
      summary?.staged && !summary.unstaged && (newStatus === "added" || newStatus === "modified"),
    );

    if (newStatus !== this.#status || staged !== this.#staged) {
      this.#status = newStatus;
      this.#staged = staged;
      this.emitter?.emit("did-status-change", newStatus);
    }
  }

  isPathEqual(pathToCompare) {
    return this.path === pathToCompare || this.realPath === pathToCompare;
  }
};
