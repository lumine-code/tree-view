const ChildProcess = require("child_process");
const path = require("path");

const IDLE_SHUTDOWN_DELAY = 30_000;

function notify(listener, label, payload) {
  try {
    listener?.(payload);
  } catch (error) {
    console.error(`File operation ${label} listener failed`, error);
  }
}

function cancelledResult(operation) {
  return operation === "copy" ? { cancelled: true, creates: [] } : { cancelled: true, renames: [] };
}

function ensureOperationChanges(error, operation) {
  const property = operation === "copy" ? "creates" : "renames";
  if (!Array.isArray(error[property])) error[property] = [];
  return error;
}

// Serializes disk-heavy work through a lazily-created child. Keeping the child
// briefly after completion amortizes process startup across multi-entry pastes
// without paying for an idle process throughout the editor session.
module.exports = class FileOperationProcess {
  constructor({ onDidStart, onDidProgress, onDidFinish, onDidChange, onConflict } = {}) {
    this.onDidStart = onDidStart;
    this.onDidProgress = onDidProgress;
    this.onDidFinish = onDidFinish;
    this.onDidChange = onDidChange;
    this.onConflict = onConflict;
    this.queue = [];
    this.queuePaused = false;
    this.queueCompleted = 0;
    this.nextJobId = 1;
    this.destroyed = false;
  }

  run(operation, sourcePath, destinationPath, { executionPlan, onWillRun } = {}) {
    if (this.destroyed) {
      return Promise.reject(new Error("The file operation process has been destroyed."));
    }
    if (!this.current && this.queue.length === 0) this.queueCompleted = 0;

    const id = this.nextJobId++;
    const promise = new Promise((resolve, reject) => {
      this.queue.push({
        id,
        operation,
        sourcePath,
        destinationPath,
        executionPlan,
        onWillRun,
        resolve,
        reject,
      });
      this.pump();
      this.didChange();
    });
    promise.operationId = id;
    return promise;
  }

  getOperations() {
    const summarize = (job, state) => ({
      id: job.id,
      operation: job.operation,
      sourcePath: job.sourcePath,
      destinationPath: job.destinationPath,
      phase: job.phase,
      entries: job.entries,
      bytesTotal: job.bytesTotal,
      cancelRequested: job.cancelRequested === true,
      state,
    });
    return [
      ...(this.current ? [summarize(this.current, "running")] : []),
      ...this.queue.map((job) => summarize(job, "queued")),
    ];
  }

  cancel(jobId) {
    const queuedIndex = this.queue.findIndex((job) => job.id === jobId);
    if (queuedIndex !== -1) {
      const [job] = this.queue.splice(queuedIndex, 1);
      if (this.queue.length === 0) this.queuePaused = false;
      job.resolve(cancelledResult(job.operation));
      this.didChange();
      return true;
    }

    if (this.current?.id !== jobId || this.current.cancelRequested) return false;
    this.current.cancelRequested = true;
    this.current.phase = "cancelling";
    notify(this.onDidProgress, "progress", { ...this.current });
    this.didChange();
    try {
      this.childProcess?.send({ type: "cancel", jobId });
    } catch (error) {
      this.finishCurrent(error);
    }
    return true;
  }

  isQueuePaused() {
    return this.queuePaused;
  }

  getQueueProgress() {
    return {
      completed: this.queueCompleted,
      total: this.queueCompleted + (this.current ? 1 : 0) + this.queue.length,
    };
  }

  pauseQueue() {
    if (this.destroyed || this.queuePaused || this.queue.length === 0) return false;
    this.queuePaused = true;
    this.didChange();
    return true;
  }

  resumeQueue() {
    if (this.destroyed || !this.queuePaused) return false;
    this.queuePaused = false;
    this.pump();
    this.didChange();
    return true;
  }

  clearQueue() {
    if (this.destroyed || this.queue.length === 0) return false;
    const queuedJobs = this.queue.splice(0);
    this.queuePaused = false;
    for (const job of queuedJobs) job.resolve(cancelledResult(job.operation));
    this.pump();
    this.didChange();
    return true;
  }

  didChange() {
    notify(this.onDidChange, "change", this.getOperations());
  }

  pump() {
    if (this.current || this.destroyed) return;
    if (this.queuePaused && this.queue.length > 0) return;
    this.queuePaused = false;

    const job = this.queue.shift();
    if (!job) {
      this.scheduleIdleShutdown();
      return;
    }

    clearTimeout(this.idleShutdownTimer);
    this.idleShutdownTimer = null;
    this.current = job;
    notify(job.onWillRun, "will-run", job);
    notify(this.onDidStart, "start", job);
    this.didChange();

    try {
      const child = this.getChildProcess();
      child.send({
        type: "run",
        jobId: job.id,
        operation: job.operation,
        sourcePath: job.sourcePath,
        destinationPath: job.destinationPath,
        executionPlan: job.executionPlan,
      });
      if (job.cancelRequested) child.send({ type: "cancel", jobId: job.id });
    } catch (error) {
      this.finishCurrent(error);
    }
  }

  getChildProcess() {
    if (this.childProcess?.connected) return this.childProcess;

    const workerPath = path.join(__dirname, "file-operation-worker.js");
    const child = ChildProcess.fork(workerPath, [], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    this.childProcess = child;
    child.on("message", (message) => this.handleMessage(child, message));
    child.on("error", (error) => this.handleChildFailure(child, error));
    child.on("exit", (code, signal) => {
      const detail = signal ? `signal ${signal}` : `exit code ${code}`;
      this.handleChildFailure(child, new Error(`File operation process stopped (${detail}).`));
    });
    return child;
  }

  handleMessage(child, message) {
    if (child !== this.childProcess || message?.jobId !== this.current?.id) return;

    switch (message.type) {
      case "progress":
        Object.assign(this.current, message.progress);
        if (this.current.cancelRequested) this.current.phase = "cancelling";
        notify(this.onDidProgress, "progress", { ...this.current });
        break;
      case "conflict":
        void this.resolveConflict(child, message);
        break;
      case "complete":
        this.finishCurrent(null, message.result);
        break;
      case "error":
        this.finishCurrent(this.deserializeError(message.error));
        break;
    }
  }

  async resolveConflict(child, message) {
    let resolution = "cancel";
    try {
      resolution = (await this.onConflict?.(message.conflict)) ?? resolution;
    } catch (error) {
      console.error("Unable to resolve file operation conflict", error);
    }

    if (!["replace", "skip", "cancel"].includes(resolution)) resolution = "cancel";
    // The operation may have been cancelled, or the worker may have failed,
    // while the renderer was waiting for the user's answer. Do not send that
    // stale answer to a replacement worker or finish whichever job followed it.
    if (child !== this.childProcess || message.jobId !== this.current?.id) return;
    try {
      child.send({
        type: "resolve-conflict",
        jobId: message.jobId,
        conflictId: message.conflictId,
        resolution,
      });
    } catch (error) {
      if (child === this.childProcess && message.jobId === this.current?.id) {
        this.finishCurrent(error);
      }
    }
  }

  deserializeError(serialized = {}) {
    const error = new Error(serialized.message || "File operation failed.");
    if (serialized.code) error.code = serialized.code;
    if (serialized.stack) error.stack = serialized.stack;
    for (const property of [
      "creates",
      "renames",
      "partial",
      "skipped",
      "cancelled",
      "cleanupError",
      "cleanupPath",
    ]) {
      if (serialized[property] !== undefined) error[property] = serialized[property];
    }
    return error;
  }

  finishCurrent(error, result) {
    const job = this.current;
    if (!job) return;

    this.current = null;
    this.queueCompleted++;
    if (error) ensureOperationChanges(error, job.operation);
    notify(this.onDidFinish, "finish", { ...job, error, result });
    if (error) {
      job.reject(error);
    } else {
      job.resolve(result);
    }
    if (this.destroyed) this.finishDestroy();
    else this.pump();
    this.didChange();
  }

  handleChildFailure(child, error) {
    if (child !== this.childProcess) return;

    child.removeAllListeners();
    this.childProcess = null;
    if (child.exitCode == null && child.signalCode == null) child.kill();
    if (this.current) this.finishCurrent(error);
  }

  scheduleIdleShutdown() {
    if (!this.childProcess || this.idleShutdownTimer) return;
    this.idleShutdownTimer = setTimeout(() => {
      this.idleShutdownTimer = null;
      this.stopChildProcess();
    }, IDLE_SHUTDOWN_DELAY);
  }

  stopChildProcess() {
    const child = this.childProcess;
    if (!child) return;

    this.childProcess = null;
    child.removeAllListeners();
    child.kill();
  }

  finishDestroy() {
    if (!this.destroyed || this.current || this.destroyFinished) return;
    this.destroyFinished = true;
    this.stopChildProcess();
    this.resolveDestroy?.();
  }

  destroy() {
    if (this.destroyPromise) return this.destroyPromise;
    this.destroyed = true;
    this.queuePaused = false;
    clearTimeout(this.idleShutdownTimer);
    this.idleShutdownTimer = null;
    this.destroyPromise = new Promise((resolve) => (this.resolveDestroy = resolve));

    for (const job of this.queue.splice(0)) {
      job.reject(
        ensureOperationChanges(
          new Error("The file operation was cancelled because tree-view closed."),
          job.operation,
        ),
      );
    }
    if (this.current && !this.current.cancelRequested) this.cancel(this.current.id);
    this.finishDestroy();
    return this.destroyPromise;
  }
};
