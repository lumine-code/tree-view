"use strict";

const path = require("node:path");

const OPERATION_STATUS_DELAY = 250;

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = units[0];
  for (let i = 1; i < units.length && value >= 1024; i++) {
    value /= 1024;
    unit = units[i];
  }
  const digits = value >= 10 || unit === "B" ? 0 : 1;
  return `${value.toFixed(digits)} ${unit}`;
}

function getOperationKind(operation) {
  switch (operation) {
    case "copy":
      return { icon: "clippy", label: "Copy" };
    case "move":
      return { icon: "diff-renamed", label: "Move" };
    default:
      return { icon: "file", label: "File operation" };
  }
}

function createOperationCommandButton({ className, icon, title, command }) {
  const button = document.createElement("button");
  button.type = "button";
  button.classList.add(
    "btn",
    "btn-xs",
    "native-key-bindings",
    "icon",
    lumine.icons.classNameFor(icon),
    "tree-view-operation-button",
    className,
  );
  button.title = title;
  button.setAttribute("aria-label", title);
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const commandName = typeof command === "function" ? command() : command;
    if (commandName) lumine.commands.dispatch(lumine.workspace.getElement(), commandName);
  });
  return button;
}

module.exports = class OperationStatus {
  constructor(queue) {
    this.queue = queue;
    this.element = document.createElement("div");
    this.element.classList.add("tree-view-operation-status");
    this.element.hidden = true;

    this.header = document.createElement("div");
    this.header.classList.add("tree-view-operation-header");
    this.progressLabel = document.createElement("span");
    this.progressLabel.classList.add("tree-view-operation-progress-label");
    this.progress = document.createElement("progress");
    this.progress.classList.add("tree-view-operation-progress");
    this.progress.max = 1;
    this.progress.value = 0;
    this.pauseButton = createOperationCommandButton({
      className: "tree-view-operation-pause",
      icon: "playback-pause",
      title: "Pause queue after the current operation",
      command: () =>
        this.queue?.isQueuePaused() ? "tree-view:resume-queue" : "tree-view:pause-queue",
    });
    this.clearButton = createOperationCommandButton({
      className: "tree-view-operation-clear",
      icon: "trashcan",
      title: "Clear queued operations",
      command: "tree-view:clear-queue",
    });
    this.header.append(this.progressLabel, this.progress, this.pauseButton, this.clearButton);

    this.list = document.createElement("div");
    this.list.classList.add("tree-view-operation-list");
    this.list.setAttribute("data-scrollbar", "auto");
    this.list.setAttribute("data-scroll-wheel", "");
    this.element.append(this.header, this.list);
  }

  dispose() {
    this.disposed = true;
    this.current = null;
    this.service = this.selection = null;
    this.clear();
  }

  releaseBusy() {
    const handle = this.busyProvider;
    this.busyProvider = null;
    handle?.dispose();
  }

  get busySignal() {
    return this.selection ? (this.selection.current ?? null) : this.service;
  }

  setBusySignal(service, selection) {
    if (this.disposed) return;
    this.selection = selection;
    this.service = selection ? null : service;

    this.releaseBusy();
    if (this.current && !this.busyProvider) this.showBusy();
  }

  begin(operation) {
    if (this.disposed) return;
    this.current = {
      ...operation,
      phase: operation.operation === "copy" ? "copying" : "moving",
      startedAt: Date.now(),
    };
    this.showBusy();
    if (this.disposed || !this.current) return;
    // One delay covers the whole uninterrupted queue lifetime. A sequence of
    // short jobs should neither flash the panel by briefly having two entries
    // nor keep postponing it each time the worker advances to the next one.
    if (this.element.hidden && this.delay == null) {
      this.delay = setTimeout(() => {
        this.delay = null;
        if (this.queue.getOperations().length === 0) return;
        this.show();
      }, OPERATION_STATUS_DELAY);
    }
  }

  update(progress) {
    if (!this.current || progress.id !== this.current.id) return;
    const previousTitle = this.getBusyOperationTitle();
    Object.assign(this.current, progress);
    const nextTitle = this.getBusyOperationTitle();
    if (this.busyProvider && previousTitle !== nextTitle) {
      this.busyProvider.changeTitle(nextTitle, previousTitle);
    }
    if (!this.element.hidden) this.renderCurrent();
  }

  finish() {
    this.current = null;
    this.releaseBusy();
    if (this.queue.getOperations().length === 0) this.clear();
  }

  queueChanged(operations) {
    if (operations.length === 0) {
      this.clear();
    } else if (!this.element.hidden) {
      this.render();
    }
  }

  show() {
    clearTimeout(this.delay);
    this.delay = null;
    this.element.hidden = false;
    this.render();
    if (!this.interval) {
      this.interval = setInterval(() => this.renderCurrent(), 1000);
    }
  }

  clear() {
    clearTimeout(this.delay);
    clearInterval(this.interval);
    this.delay = null;
    this.interval = null;
    this.element.hidden = true;
    this.list.replaceChildren();
    this.releaseBusy();
  }

  showBusy() {
    const service = this.busySignal;
    const operation = this.current;
    if (!service || !operation) return;
    const handle = service.create();
    if (this.current !== operation || this.busySignal !== service || this.busyProvider) {
      handle?.dispose();
      return;
    }
    this.busyProvider = handle;
    try {
      handle?.add(this.getBusyOperationTitle());
    } catch (error) {
      if (this.busyProvider === handle) this.releaseBusy();
      throw error;
    }
  }

  getOperationAction(operation = this.current) {
    switch (operation?.phase) {
      case "copying":
        return "Copying";
      case "copying-to-move":
        return "Copying to move";
      case "cancelling":
        return "Cancelling";
      default:
        return operation?.operation === "copy" ? "Copying" : "Moving";
    }
  }

  getBusyOperationTitle() {
    const name = path.basename(this.current.sourcePath);
    return `tree-view: ${this.getOperationAction()} ${name}`;
  }

  renderHeader(operations) {
    const { completed, total } = this.queue.getQueueProgress();
    const hasQueuedOperations = operations.some((operation) => operation.state === "queued");
    const queuePaused = this.queue.isQueuePaused();
    const progressText = `${completed} / ${total}`;
    const progressTitle = `${completed} of ${total} file operations finished`;

    this.progressLabel.textContent = progressText;
    this.progressLabel.title = progressTitle;
    this.progress.max = Math.max(total, 1);
    this.progress.value = Math.min(completed, total);
    this.progress.setAttribute("aria-label", progressTitle);

    this.header.classList.toggle("is-paused", queuePaused);
    this.pauseButton.classList.toggle(lumine.icons.classNameFor("playback-pause"), !queuePaused);
    this.pauseButton.classList.toggle(lumine.icons.classNameFor("playback-play"), queuePaused);
    this.pauseButton.title = queuePaused
      ? "Resume queue"
      : "Pause queue after the current operation";
    this.pauseButton.setAttribute("aria-label", this.pauseButton.title);
    this.pauseButton.disabled = !hasQueuedOperations;
    this.clearButton.disabled = !hasQueuedOperations;
  }

  render() {
    const operations = this.queue.getOperations();
    this.renderHeader(operations);
    this.list.replaceChildren();
    for (const originalOperation of operations) {
      let operation = originalOperation;
      if (operation.id === this.current?.id) {
        operation = { ...operation, ...this.current };
      }

      const row = document.createElement("div");
      row.classList.add("tree-view-operation-row");
      row.classList.toggle("is-queued", operation.state === "queued");
      row.dataset.operationId = operation.id;

      let indicator = null;
      if (operation.state === "running") {
        indicator = document.createElement("span");
        indicator.classList.add("tree-view-operation-indicator");
        indicator.classList.add("loading", "loading-spinner-tiny", "inline-block");
        const stateLabel = operation.phase === "cancelling" ? "Cancelling" : "Running";
        indicator.title = stateLabel;
        indicator.setAttribute("role", "img");
        indicator.setAttribute("aria-label", stateLabel);
      }

      const kind = getOperationKind(operation.operation);
      const kindIndicator = document.createElement("span");
      kindIndicator.classList.add(
        "icon",
        lumine.icons.classNameFor(kind.icon),
        "tree-view-operation-kind",
      );
      kindIndicator.title = kind.label;
      kindIndicator.setAttribute("role", "img");
      kindIndicator.setAttribute("aria-label", kind.label);

      const label = document.createElement("span");
      label.classList.add("tree-view-operation-label");
      label.textContent = this.getLabel(operation);

      const actionLabel = operation.state === "queued" ? "Remove from queue" : "Cancel operation";
      row.title = [
        operation.cancelRequested ? "Cancellation requested" : `${actionLabel} with left click`,
        operation.sourcePath,
        operation.destinationPath,
      ]
        .filter(Boolean)
        .join("\n");
      if (operation.cancelRequested) {
        row.setAttribute("aria-disabled", "true");
      } else {
        row.classList.add("is-cancellable");
        row.tabIndex = 0;
        row.setAttribute("role", "button");
        row.setAttribute(
          "aria-label",
          `${operation.state === "queued" ? "Queued" : "Running"} ${kind.label}: ${path.basename(operation.sourcePath)}. ${actionLabel}`,
        );
        const cancel = (event) => {
          event.preventDefault();
          event.stopPropagation();
          this.queue.cancel(operation.id);
        };
        row.addEventListener("click", cancel);
        row.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") cancel(event);
        });
      }

      row.append(kindIndicator, label);
      if (indicator) row.appendChild(indicator);
      this.list.appendChild(row);
    }
  }

  renderCurrent() {
    const operation = this.current;
    if (!operation) return;
    const row = this.list.querySelector(`[data-operation-id="${operation.id}"]`);
    const label = row?.querySelector(".tree-view-operation-label");
    if (label) label.textContent = this.getLabel(operation);
  }

  getLabel(operation) {
    const parts = [path.basename(operation.sourcePath)];
    if (operation.state !== "queued") {
      if (operation.entries > 1) {
        parts.push(`${operation.entries} items`);
      } else {
        const size = formatBytes(operation.bytesTotal);
        if (size) parts.push(size);
      }
      const elapsed = Math.floor((Date.now() - operation.startedAt) / 1000);
      parts.push(elapsed === 0 ? "<1s" : `${elapsed}s`);
    }
    return parts.join(" · ");
  }
};
