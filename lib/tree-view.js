const path = require("path");
const os = require("os");
const { pathToFileURL } = require("url");
const { webUtils } = require("electron");
const fs = require("./operations/fs-compat");
const { EMPTY_SELECTION } = require("./rows/selection-snapshot");
const {
  ListGeometry,
  AnimationFrame,
  CompositeDisposable,
  Disposable,
  Emitter,
} = require("lumine");

const {
  repoForPath,
  getStyleObject,
  getDuplicateCopyPath,
  treeViewDockPlacement,
} = require("./helpers");

const FileOperationProcess = require("./operations/file-operation-process");
const MoveDestinations = require("./operations/move-destinations");
const OperationStatus = require("./operations/operation-status");
const {
  isPreparation,
  commitPreparation,
  disposePreparation,
} = require("./operations/file-operation-preparation");

let IgnoredNames; // Defer requiring until actually needed

const Directory = require("./entries/directory");
const RootDragAndDrop = require("./rows/root-drag-and-drop");
const DragLayout = require("./rows/drag-layout");
const TreeEntry = require("./rows/tree-entry");
const TreeRowView = require("./rows/tree-row-view");
const TreeRowWindow = require("./rows/tree-row-window");
const TreeRootSection = require("./rows/tree-root-section");
const repositoryStatusObserver = require("./status/repository-status-observer");
const createDirectoryFilter = require("./entries/directory-filter");
const { sortEntries, sortEntriesAsync } = require("./entries/entry-sorting");
const listingBudget = require("./entries/listing-budget");
const {
  readSortingOptions,
  sameSortingOptions,
  SORTING_CONFIG_KEYS,
} = require("./entries/sorting-config");

const TREE_VIEW_URI = "lumine://tree-view";
const TREE_VIEW_CLIPBOARD_FORMAT = "application/lumine-tree-view";
const TREE_VIEW_CLIPBOARD_VERSION = 1;

const DELETE_CONFIRMATION_PATH_LIMIT = 5;
const WATCHER_BATCH_SIZE = 8;

function toggleConfig(keyPath) {
  return lumine.config.set(keyPath, !lumine.config.get(keyPath));
}

function openingActionForMouseEvent(event, entry) {
  if (event.button !== 0 || event.metaKey || !entry || entry.specialRoot) return null;
  if (event.altKey && event.shiftKey && !event.ctrlKey) return "showInFolder";
  if (event.altKey && !event.shiftKey) return event.ctrlKey ? "openExternal" : "launcher";
  return null;
}

function matchesOpenItem(workspace, uri, item) {
  return workspace.getItemURI(item) === uri || item?.getPath?.() === uri;
}

// Listings already index models by name and record each model's insertion
// slot. A synchronous reload may have used a different order, so only trust
// a slot still owned by that model.
function indexedChild(parent, name) {
  const model = parent.directory?.entries?.get(name);
  if (!model) return null;
  const child = parent.children[model.indexInParentDirectory];
  return child?.item === model ? child : null;
}

// A recursive command may follow independent aliases, but must never walk
// back into its own branch (including a parent inside a compact row).
function unsafeRecursiveLink(entry) {
  const link = entry.directory;
  if (!link?.symlink) return false;
  // Realpath may have failed. Leave this link available for manual expansion.
  if (link.realPath === link.path) return true;
  for (let parent = entry.parent; parent; parent = parent.parent) {
    const target = parent.directory?.realPath;
    if (target && (link.isPathEqual(target) || link.contains(target))) return true;
  }
  return false;
}

function debounce(fn, wait) {
  let timeout;
  let canceled = false;
  const callback = function (...args) {
    if (canceled) return;
    clearTimeout(timeout);
    timeout = setTimeout(() => fn.apply(this, args), wait);
  };
  callback.cancel = () => {
    canceled = true;
    clearTimeout(timeout);
  };
  return callback;
}

let nextId = 1;

class TreeView {
  constructor(state = {}, activationSignal) {
    this.id = nextId++;
    this.activationSignal = activationSignal;

    this.element = document.createElement("div");
    this.element.classList.add("tool-panel", "tree-view");
    this.element.tabIndex = -1;

    this.viewport = document.createElement("div");
    this.viewport.classList.add("tree-view-viewport");
    // Pinned rows and scrolling rows share a single pointer target. Keep
    // hover writes off the containers that own every expanded directory.
    this.viewport.dataset.scrollHoverScope = "local";
    this.rootsLoadingView = lumine.views.createDockLoadingView({
      icon: this.getIconName(),
      message: "Loading project files…",
    });
    this.rootsLoadingView.hidden = true;

    this.scroller = document.createElement("div");
    this.scroller.classList.add("tree-view-scroller");
    this.scroller.setAttribute("data-scrollbar", "auto");
    // Sticky rows paint at 100. Authored chrome configuration survives the
    // manager replacing its controller when this pane is detached or moved.
    this.scroller.setAttribute("data-scrollbar-z-index", "101");

    this.list = document.createElement("ol");
    this.list.classList.add("tree-view-root", "full-menu", "list-tree", "focusable-panel");
    this.list.setAttribute("role", "tree");

    // Keep the two row shapes the model needs in their own, non-rendering
    // list. A ResizeObserver can then report theme-driven height changes after
    // the browser's layout pass instead of a stylesheet event forcing layout
    // for every mounted row.
    this.rowMetrics = document.createElement("ol");
    this.rowMetrics.classList.add("tree-view-row-metrics", "list-tree");
    this.rowMetrics.setAttribute("aria-hidden", "true");

    this.regularRowMetricsProbe = document.createElement("li");
    this.regularRowMetricsProbe.classList.add(
      "tree-view-metrics-probe",
      "file",
      "entry",
      "list-item",
    );
    this.regularRowMetricsProbe.textContent = "M";

    this.rootRowMetricsProbe = document.createElement("li");
    this.rootRowMetricsProbe.classList.add(
      "tree-view-metrics-probe",
      "directory",
      "entry",
      "list-nested-item",
      "project-root",
      "expanded",
    );
    this.rootHeaderMetricsProbe = document.createElement("div");
    this.rootHeaderMetricsProbe.classList.add("header", "list-item", "project-root-header");
    this.rootHeaderMetricsProbe.textContent = "M";
    this.rootRowMetricsProbe.appendChild(this.rootHeaderMetricsProbe);
    this.rowMetrics.append(this.regularRowMetricsProbe, this.rootRowMetricsProbe);

    this.stickyHeaderLayer = document.createElement("div");
    this.stickyHeaderLayer.classList.add("tree-view-sticky-header-layer");
    this.stickyHeaderLayer.setAttribute("aria-hidden", "true");
    this.stickyHeaderLayer.hidden = true;

    this.stickyHeaderList = document.createElement("ol");
    this.stickyHeaderList.classList.add("tree-view-sticky-header-list", "full-menu", "list-tree");
    this.stickyHeaderLayer.appendChild(this.stickyHeaderList);
    this.scroller.appendChild(this.list);
    this.viewport.append(this.scroller, this.stickyHeaderLayer);
    this.element.append(this.viewport, this.rootsLoadingView, this.rowMetrics);

    this.fileOperationProcess = new FileOperationProcess({
      onDidStart: (operation) => this.operationStatusView.begin(operation),
      onDidProgress: (progress) => this.operationStatusView.update(progress),
      onDidFinish: () => this.operationStatusView.finish(),
      onDidChange: (operations) => this.operationStatusView.queueChanged(operations),
      onConflict: (conflict) => this.resolveFileOperationConflict(conflict),
    });
    this.operationStatusView = new OperationStatus(this.fileOperationProcess);
    this.operationStatus = this.operationStatusView.element;
    this.element.appendChild(this.operationStatus);

    this.stickyHeaderMode = "none";
    this.stickyHeaderExitBehavior = "slide";
    this.stickyHeaderEntries = [];
    this.stickyHeaderUpdateFrame = new AnimationFrame();
    this.dockRestoreFrame = new AnimationFrame();
    this.expansionFrame = new AnimationFrame();
    this.focusOutFrame = new AnimationFrame();
    this.dragImageFrame = new AnimationFrame();

    this.treeEntries = new Set();
    this.projectDirectories = new Map();
    this.pathCandidates = new Set();
    this.aliasParents = new Set();
    this.visibleRows = [];
    this.rowTops = [0];
    this.rowViews = new Map();
    this.selectedEntries = new Set();
    this.regularRowHeight = 24;
    this.rootRowHeight = 32;
    this.contentWidth = 0;
    this.scrollportWidth = 0;
    this.scrollportHeight = 0;
    this.scrollEndInset = 0;
    this.viewportMetricsFresh = false;
    this.stickyHeaderClipPath = null;
    // The scroll position every internal reader consults instead of the
    // element: reading scrollTop back forces layout whenever the tree has
    // pending writes, and rebuilds must stay pure writes. The scroll listener
    // and setScrollTop/setScrollLeft keep it current.
    this.scrollPosition = { top: 0, left: 0 };

    this.disposables = new CompositeDisposable(
      this.stickyHeaderUpdateFrame,
      this.dockRestoreFrame,
      this.expansionFrame,
      this.focusOutFrame,
      this.dragImageFrame,
    );
    this.fileOperationPreparationController = new AbortController();
    this.disposables.add(
      lumine.workspaceDrops.addTarget(
        this.element,
        {
          surface: "tree-view",
          // Keep tree drops as the local boundary, but let pane-item drags
          // reach the pane fallback. The fallback is what supplies the split
          // affordance when a tab is dragged over the tree in a dock.
          allowPaneFallback: true,
          canDrop: () => false,
        },
        { priority: 1000 },
      ),
    );
    this.emitter = new Emitter();
    this.disposables.add(
      lumine.config.observe("tree-view.treeAppearance", (appearance) => {
        this.setTreeAppearance(appearance);
      }),
      lumine.config.observe("tree-view.stickyHeaders", (mode) => {
        this.setStickyHeaderMode(mode);
      }),
      lumine.config.observe("tree-view.stickyHeaderExitBehavior", (behavior) => {
        this.setStickyHeaderExitBehavior(behavior);
      }),
    );

    if (typeof ResizeObserver === "function") {
      this.rowMetricsResizeObserver = new ResizeObserver(() => {
        if (this.measureRowHeights()) this.rebuildVisibleRows();
      });
      this.rowMetricsResizeObserver.observe(this.regularRowMetricsProbe, { box: "border-box" });
      this.rowMetricsResizeObserver.observe(this.rootHeaderMetricsProbe, { box: "border-box" });

      // Content and scrollport metrics arrive here, after the engine's own
      // layout pass, where reading them is free. Rebuilds consume the cached
      // values and never measure on their own — see renderVisibleRows.
      this.metricsResizeObserver = new ResizeObserver(() => this.refreshViewportMetrics());
      this.metricsResizeObserver.observe(this.list);
      this.metricsResizeObserver.observe(this.scroller);
    }

    this.roots = [];
    this.rootsUpdateGeneration = 0;
    this.revealGeneration = 0;
    this.pendingRevealBranch = null;
    this.projectRootsUpdateQueued = false;

    this.selectOnMouseUp = null;
    this.lastFocusedEntry = null;
    this.ignoredPatterns = [];
    this.useSyncFS = false;
    this.currentlyOpening = new Map();
    this.retargetingMoves = new Set();

    this.dropTargetRow = null;
    this.rootDragAndDrop = new RootDragAndDrop(this);

    this.specialRoots = [];

    this.handleEvents();
    this.restoreState(state);

    if (typeof lumine.scrollbars.createPageScroller === "function") {
      this.scrollNavigation = lumine.scrollbars.bindNavigation(this.element, {
        stepsOnly: true,
        viewport: this.scroller,
        wheel: {
          target: this.stickyHeaderLayer,
          getLineHeight: () => this.regularRowHeight,
        },
        onScroll: (top, left) => this.didScroll(top, left),
      });
      this.disposables.add(this.scrollNavigation);
    }
    this.disposables.add(
      this.onEntryMoved(() => this.refreshSpecialRoots()),
      this.onMoveEntryFailed(() => this.refreshSpecialRoots()),
      this.onEntryDeleted(() => {
        this.refreshSpecialRoots();
      }),
      lumine.scrollbars.observe(this.scroller, (geometry) =>
        this.updateScrollbarGeometry(geometry),
      ),
    );
  }

  restoreState(state = {}) {
    const serializedSelection = state.selectedPaths?.length > 0 ? state.selectedPaths : null;
    const rootsRestored = this.updateRoots(
      state.directoryExpansionStates,
      serializedSelection
        ? {
            selectedPaths: serializedSelection,
            focusedPath: serializedSelection.at(-1),
          }
        : null,
    );

    if (!serializedSelection) {
      this.selectEntry(this.roots[0]);
    }

    this.stateRestorationObserver?.disconnect();
    this.stateRestorationObserver = null;
    if (state.scrollTop != null || state.scrollLeft != null) {
      // The workspace detaches persistent dock items before deserializing its
      // layout. Apply offsets after rows load and the viewport has dimensions.
      const generation = this.rootsUpdateGeneration;
      Promise.resolve(rootsRestored).then(() => {
        if (this.destroyed || generation !== this.rootsUpdateGeneration) return;
        const applyOffsets = () => {
          if (!this.isVisible()) return false;
          this.setScrollTop(state.scrollTop ?? 0);
          this.setScrollLeft(state.scrollLeft ?? 0);
          this.updateStickyHeaderOverlay();
          return true;
        };
        if (applyOffsets()) return;
        const observer = new IntersectionObserver(() => {
          if (generation === this.rootsUpdateGeneration && !applyOffsets()) return;
          observer.disconnect();
          if (this.stateRestorationObserver === observer) this.stateRestorationObserver = null;
        });
        this.stateRestorationObserver = observer;
        observer.observe(this.element);
      });
    }

    if (state.width > 0) {
      this.element.style.width = `${state.width}px`;
    }

    return rootsRestored;
  }

  serialize() {
    let { left: scrollLeft, top: scrollTop } = this.scrollPosition;
    let width = parseInt(this.element.style.width || 0, 10);

    class ExpansionStateBuilder {
      constructor(roots) {
        for (let root of roots) {
          this[root.directory.path] = root.directory.serializeExpansionState({ forStorage: true });
        }
      }
    }

    return {
      directoryExpansionStates: new ExpansionStateBuilder(this.roots),
      deserializer: "TreeView",
      selectedPaths: Array.from(this.getSelectedEntries(), (item) => item.getPath()),
      scrollLeft,
      scrollTop,
      width,
    };
  }

  destroy() {
    if (this.destroyed) return this.operationsDestroyed;
    this.destroyed = true;
    this.dragLayout?.finish();
    this.rootsUpdateGeneration++;
    this.setRootsLoading(false);
    this.pendingRevealBranch = null;
    this.fileOperationPreparationController.abort();
    const operationsDestroyed = this.fileOperationProcess.destroy();
    this.operationsDestroyed = operationsDestroyed;
    this.addProjectsView?.destroy();
    this.operationStatusView.dispose();
    this.dragImage?.remove();
    this.dragImage = null;
    this.destroyRowViews();
    this.clearStickyHeaderViews();
    this.rowMetricsResizeObserver?.disconnect();
    this.metricsResizeObserver?.disconnect();
    this.stateRestorationObserver?.disconnect();
    this.stateRestorationObserver = null;
    for (let root of this.roots) {
      root.directory.destroy();
      this.unregisterTreeEntry(root);
    }
    for (const section of this.specialRoots) {
      section.destroy();
    }
    this.specialRoots = [];
    // A dock or an outstanding operation can keep the disposed view alive.
    // Drop its projection as well as the models' own child lists.
    this.roots = [];
    this.visibleRows = [];
    this.rowTops = [0];
    this.selectedEntries.clear();
    this.lastFocusedEntry = null;
    this.selectionSnapshot = null;
    this.selectOnMouseUp = null;
    this.pendingVisibilityChanges = null;
    this.disposables.dispose();
    this.rootDragAndDrop.dispose();
    this.emitter.emit("did-destroy");
    return operationsDestroyed;
  }

  get busySignal() {
    return this.operationStatusView.busySignal;
  }

  setBusySignal(service, selection) {
    this.operationStatusView.setBusySignal(service, selection);
  }

  pauseOperationQueue() {
    return this.fileOperationProcess.pauseQueue();
  }

  resumeOperationQueue() {
    return this.fileOperationProcess.resumeQueue();
  }

  clearOperationQueue() {
    return this.fileOperationProcess.clearQueue();
  }

  async resolveFileOperationConflict({ relativePath }) {
    const chosen = await lumine.window.confirm({
      message: `'${relativePath}' already exists`,
      detail: "Do you want to replace it?",
      buttons: ["Replace file", "Skip", "Cancel"],
    });
    return ["replace", "skip", "cancel"][chosen] ?? "cancel";
  }

  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  getTitle() {
    return "Project";
  }

  getIconName() {
    return "file-submodule";
  }

  getURI() {
    return TREE_VIEW_URI;
  }

  setTreeAppearance(appearance) {
    this.element.classList.toggle("tree-view-classic", appearance === "classic");
  }

  setStickyHeaderMode(mode) {
    this.stickyHeaderMode = mode;
    this.element.classList.toggle("sticky-headers", mode !== "none");

    if (mode === "none") {
      this.stickyHeaderUpdateFrame.cancel();
      this.renderStickyHeaderEntries([]);
    } else {
      this.scheduleStickyHeadersUpdate();
    }
  }

  setStickyHeaderExitBehavior(behavior = "slide") {
    this.stickyHeaderExitBehavior = behavior;
    this.scheduleStickyHeadersUpdate();
  }

  scheduleStickyHeadersUpdate() {
    this.updateSelectionSnapshot();
    if (this.destroyed || this.dockSuspended || this.stickyHeaderMode === "none") return;
    this.stickyHeaderUpdateFrame.schedule(this.element.ownerDocument.defaultView, () => {
      this.updateStickyHeaderOverlay();
    });
  }

  didScroll(top, left) {
    if (this.dockSuspended || this.restoreDockScroll) return;
    if (
      this.paintedTop === top &&
      this.paintedLeft === left &&
      this.scrollPosition.top === top &&
      this.scrollPosition.left === left
    )
      return;
    const verticalOnly = this.paintedLeft === left;
    this.scrollPosition.top = top;
    this.scrollPosition.left = left;
    this.updateRowWindow();
    // Inside a flat run the same ancestors still fill all pinned slots.
    // The strict lower bound lets the real header take over at equality.
    const pinned = this.pinnedStack;
    if (
      verticalOnly &&
      pinned &&
      !this.stickyHeaderUpdateFrame.pending &&
      !this.selectedEntries.has(pinned.last) &&
      top > pinned.start &&
      top < pinned.end
    ) {
      const next = this.visibleRows[this.indexAtOffset(top + pinned.height)];
      if (next?.parent === pinned.last && next.kind === "file") {
        this.paintedTop = top;
        return;
      }
    }
    this.updateStickyHeadersOnScroll();
  }

  updateStickyHeadersOnScroll() {
    if (this.stickyHeaderMode !== "none") this.updateStickyHeaderOverlay(true);
  }

  // Programmatic scrolls go through these so the cached position stays
  // authoritative; scrolls the element performs on its own (wheel, scrollbar,
  // scrollIntoView) land in the scroll listener, which is the one place the
  // element is read back. A value past the scrollable end is clamped by the
  // element and the cache corrects itself on the scroll event it causes.
  // An unchanged value is not written at all: assigning scrollTop forces
  // layout just as reading it does — the engine must clamp against the
  // current scroll range — and the rebuild anchor restores the same position
  // far more often than it moves it.
  // Clamped against the row model rather than the element, because the element
  // is silent about the clamp it performs: a value past the scrollable end
  // lands where the scroller already was, and a scroll that does not move
  // fires no event to correct the cache with. The cache would then name an
  // offset the tree is not at, and `collectStickyHeaderEntries` turns an offset
  // into a row — so a stale one pins the root of some row in the middle of the
  // tree over whatever is actually at the top. The model already knows the
  // content height, and the scrollport is measured after layout, so neither
  // read costs anything here.
  maxScrollTop() {
    if (!(this.scrollportHeight > 0)) return Infinity;
    return Math.max(
      0,
      (this.rowTops[this.rowTops.length - 1] ?? 0) +
        (this.scrollEndInset ?? 0) -
        this.scrollportHeight,
    );
  }

  getContentViewportHeight() {
    return Math.max(0, (this.scrollportHeight || 0) - (this.scrollEndInset ?? 0));
  }

  updateScrollbarGeometry({ scrollEndInset = 0 }) {
    if (this.destroyed || this.scrollEndInset === scrollEndInset) return;
    const previousInset = this.scrollEndInset;
    const previousViewportHeight = this.getContentViewportHeight();
    const previousMaximum = this.maxScrollTop();
    // Core owns the actual end space. Read the resulting viewport and native
    // offset only after its geometry publication, including a clamp when the
    // horizontal rail disappears. Scroll and rebuild paths use these caches.
    this.scrollEndInset = scrollEndInset;
    if (this.dockSuspended) return;
    this.refreshViewportMetrics();
    if (scrollEndInset <= previousInset) return;

    // A synchronous reveal can precede core's first horizontal-rail layout.
    // Keep the bottom anchored only if no intervening scroll moved away.
    const scrollTop = this.scrollPosition.top;
    if (Number.isFinite(previousMaximum) && Math.abs(scrollTop - previousMaximum) <= 1) {
      this.setScrollTop(this.maxScrollTop());
      this.updateStickyHeaderOverlay();
      return;
    }
    const selected = this.selectedEntry();
    if (!selected || this.visibleRows[selected.index] !== selected) return;
    const bottom = selected.top + selected.height;
    const visibleTop = scrollTop + this.getStickyHeaderLayout().height;
    if (
      selected.top >= visibleTop &&
      bottom <= scrollTop + previousViewportHeight &&
      bottom > scrollTop + this.getContentViewportHeight()
    )
      this.scrollToEntry(selected, false);
  }

  maxScrollLeft() {
    if (!(this.scrollportWidth > 0)) return Infinity;
    return Math.max(0, this.contentWidth - this.scrollportWidth);
  }

  setScrollTop(scrollTop) {
    const value = Math.min(Math.max(0, scrollTop), this.maxScrollTop());
    if (value === this.scrollPosition.top) return;
    this.scrollPosition.top = value;
    if (this.dockSuspended) return;
    this.scroller.scrollTop = value;
    this.updateRowWindow();
  }

  setScrollLeft(scrollLeft) {
    const value = Math.min(Math.max(0, scrollLeft), this.maxScrollLeft());
    if (value === this.scrollPosition.left) return;
    this.scrollPosition.left = value;
    if (this.dockSuspended) return;
    this.scroller.scrollLeft = value;
  }

  setDockVisible(visible) {
    // The initial notification can precede mounting. Suspend only an actual
    // visible-to-hidden transition, not standalone or newly constructed trees.
    if (!visible && this.dockVisible) {
      this.dockSuspended = true;
      this.stickyHeaderUpdateFrame.cancel();
      this.dockRestoreFrame.cancel();
    }
    this.dockVisible = visible;
    if (!visible) return;
    if (this.dockSuspended) {
      this.dockSuspended = false;
      this.restoreDockScroll = true;
      if (this.rowsPending) {
        this.rowsPending = false;
        this.renderVisibleRows();
      }
      // A same-frame hide/show need not trigger ResizeObserver. Restore
      // before paint even in that case, once the pane owns its layout.
      this.dockRestoreFrame.schedule(this.element.ownerDocument.defaultView, () =>
        this.refreshViewportMetrics(),
      );
    } else this.resumeAutoReveal();
  }

  refreshViewportMetrics() {
    if (this.dockSuspended || this.destroyed) return;
    this.viewportMetricsFresh = true;
    this.contentWidth = Math.ceil(this.list.getBoundingClientRect().width);
    this.scrollportWidth = this.scroller.clientWidth;
    this.scrollportHeight = this.scroller.clientHeight;
    // The element is authoritative for the offset here too. Destroying and
    // rebuilding a scroll box resets it to the top — a dock hiding its item,
    // the stylesheet redraw below — and the engine fires no scroll event for a
    // reset it performs itself, so this is the only place the two are known to
    // have parted. A zero-sized scrollport is that destroyed state rather than
    // a scroll to the top, so the cache is left alone until the tree is back on
    // screen and can be asked where it really is.
    if (this.scrollportHeight > 0) {
      if (this.restoreDockScroll) {
        this.dockRestoreFrame.cancel();
        this.restoreDockScroll = false;
        // Hidden boxes ignore writes and can silently restore older offsets.
        // Include explicit jumps to zero and let the live viewport clamp.
        const { top, left } = this.scrollPosition;
        if (this.scroller.scrollTop !== top) this.scroller.scrollTop = top;
        if (this.scroller.scrollLeft !== left) this.scroller.scrollLeft = left;
      }
      this.scrollPosition.top = this.scroller.scrollTop;
      this.scrollPosition.left = this.scroller.scrollLeft;
      this.updateRowWindow();
      this.resumeAutoReveal();
    }
    this.updateStickyHeaderOverlay();
  }

  updateStickyHeaderOverlay(scrolling = false) {
    if (this.destroyed || this.dockSuspended) return;
    this.paintedTop = this.scrollPosition.top;
    this.paintedLeft = this.scrollPosition.left;
    // A scroll, resize or row rebuild already paints the latest selection.
    this.stickyHeaderUpdateFrame.cancel();
    const scrollLeft = this.scrollPosition.left;
    const stickyLeft = -scrollLeft;
    if (this.stickyHeaderLeft !== stickyLeft) {
      this.stickyHeaderLeft = stickyLeft;
      this.stickyHeaderList.style.left = `${stickyLeft}px`;
    }
    // The cached width, not a fresh measurement: this runs on every scroll
    // event, and reading the list back would force a layout each time.
    const width = this.contentWidth > 0 ? `${this.contentWidth}px` : "100%";
    if (this.stickyHeaderList.style.width !== width) this.stickyHeaderList.style.width = width;
    const clipLeft = Math.max(0, scrollLeft);
    const clipRight = Math.max(0, this.contentWidth - clipLeft - this.scrollportWidth);
    const clipPath =
      this.contentWidth > 0 && this.scrollportWidth > 0 && (clipLeft > 0 || clipRight > 0)
        ? `inset(0px ${clipRight}px 0px ${clipLeft}px)`
        : "";
    if (this.stickyHeaderClipPath !== clipPath) {
      this.stickyHeaderClipPath = clipPath;
      this.stickyHeaderList.style.clipPath = clipPath;
    }
    this.renderStickyHeaderEntries(this.collectStickyHeaderEntries(), scrolling);
  }

  collectStickyHeaderEntries() {
    if (this.stickyHeaderMode === "none" || this.visibleRows.length === 0) return [];

    const contentHeight = this.rowTops[this.rowTops.length - 1] ?? 0;
    if (this.scrollportHeight > 0 && contentHeight <= this.getContentViewportHeight()) return [];

    const scrollTop = this.scrollPosition.top;
    const firstIndex = this.indexAtOffset(scrollTop);
    let root = this.visibleRows[firstIndex];
    while (root?.parent) root = root.parent;
    // A sticky header supplies context for visible descendants. Expanded is
    // not enough: an empty, filtered or still-restoring directory is a leaf
    // in this row model and scrolls away just like any other ordinary row.
    const hasVisibleDescendants = (entry) =>
      entry?.kind === "directory" && entry.isExpanded && entry.subtreeEndIndex > entry.index + 1;
    if ((!root?.projectRoot && !root?.specialRoot) || !hasVisibleDescendants(root)) return [];

    // Keep at least one full content row available below the pinned stack,
    // even after a short split or a horizontal overlay consumes more space.
    const budget = this.stickyHeaderBudget();
    if (root.height > budget) return [];
    const rootBottom = this.rowTops[root.subtreeEndIndex] ?? root.top + root.height;
    const unpin = this.stickyHeaderExitBehavior === "unpin";
    const rootBoundary = scrollTop + (unpin ? root.height : 0);
    if (scrollTop <= root.top || rootBoundary >= rootBottom) return [];

    const entries = [root];
    if (this.stickyHeaderMode === "roots") return entries;

    let directory = root;
    let slot = scrollTop + root.height;

    while (directory.isExpanded && slot < rootBottom) {
      const probe = this.visibleRows[this.indexAtOffset(slot)];
      if (!probe || probe.index >= directory.subtreeEndIndex) break;

      let child = probe;
      while (child?.parent && child.parent !== directory) child = child.parent;
      if (child?.parent !== directory || !hasVisibleDescendants(child)) {
        break;
      }

      const childBottom = this.rowTops[child.subtreeEndIndex] ?? child.top + child.height;
      // Unpin before the full header would cover its remaining descendants;
      // slide keeps it until the subtree leaves the header's slot entirely.
      const childBoundary = slot + (unpin ? child.height : 0);
      if (
        child.top >= slot ||
        childBottom <= childBoundary ||
        slot + child.height > scrollTop + budget
      )
        break;

      entries.push(child);
      slot += child.height;
      directory = child;
    }

    return entries;
  }

  stickyHeaderBudget() {
    if (!(this.scrollportHeight > 0 && this.regularRowHeight > 0)) return Infinity;
    return Math.max(0, this.getContentViewportHeight() - this.regularRowHeight);
  }

  // A jump can enter a much deeper branch than the one currently on screen.
  // Compute its pinned stack before moving, so no intermediate scroll or
  // second row-window refill is needed to uncover the requested entry.
  stickyHeightBefore(entry) {
    if (!entry.parent || this.stickyHeaderMode === "none") return 0;
    const ancestors = [];
    for (let parent = entry.parent; parent; parent = parent.parent) {
      if (this.stickyHeaderMode === "directories" || !parent.parent) ancestors.push(parent);
    }
    const budget = this.stickyHeaderBudget();
    let height = 0;
    for (let i = ancestors.length - 1; i >= 0; i--) {
      if (height + ancestors[i].height > budget) break;
      height += ancestors[i].height;
    }
    return height;
  }

  getStickyHeaderLayout(entries = this.collectStickyHeaderEntries()) {
    const rows = [];
    let stackTop = 0;
    let height = 0;
    for (const entry of entries) {
      const subtreeBottom = this.rowTops?.[entry.subtreeEndIndex];
      const visibleSubtreeBottom =
        subtreeBottom == null ? Infinity : subtreeBottom - this.scrollPosition.top;
      // A following sibling pushes the ending header beneath its ancestors.
      // The visible bottom is shared by painting, selection and navigation;
      // summing full row heights would cover content already sliding back in.
      const pushOffset = Math.min(
        entry.height,
        Math.max(0, stackTop + entry.height - visibleSubtreeBottom),
      );
      const top = stackTop - pushOffset;
      rows.push({ entry, top });
      stackTop += entry.height;
      height = Math.max(height, top + entry.height);
    }
    return { rows, height };
  }

  renderStickyHeaderEntries(entries, scrolling = false) {
    const sameLength = this.stickyHeaderEntries.length === entries.length;
    let commonPrefixLength = 0;
    while (
      commonPrefixLength < entries.length &&
      commonPrefixLength < this.stickyHeaderEntries.length &&
      entries[commonPrefixLength] === this.stickyHeaderEntries[commonPrefixLength]
    ) {
      commonPrefixLength++;
    }

    while (this.stickyHeaderList.children.length > commonPrefixLength) {
      this.stickyHeaderList.lastElementChild.treeRowView?.destroy();
    }

    for (let index = commonPrefixLength; index < entries.length; index++) {
      const entry = entries[index];
      const view = new TreeRowView(this, "directory", { sticky: true });
      const element = view.bind(entry);
      element.treeRowView = view;
      this.stickyHeaderList.appendChild(element);
    }

    if (commonPrefixLength !== entries.length || this.stickyHeaderEntries.length !== entries.length)
      this.stickyHeaderEntries = entries.slice();
    const { rows, height } = this.getStickyHeaderLayout(entries);
    this.pinnedStack = null;
    const last = entries.at(-1);
    if (last && this.stickyHeaderMode === "directories") {
      const fullHeight = entries.reduce((sum, entry) => sum + entry.height, 0);
      if (height === fullHeight) {
        this.pinnedStack = {
          last,
          height,
          start: last.top + last.height - height,
          end: this.rowTops?.[last.subtreeEndIndex] - height,
        };
      }
    }
    for (let index = 0; index < this.stickyHeaderList.children.length; index++) {
      const child = this.stickyHeaderList.children[index];
      const { entry, top } = rows[index];
      // Status and selection changes already reach both copies via syncViews.
      // Scrolling within the same stack can only slide an existing header.
      const style = child.style;
      const rowTop = `${top}px`;
      if (style.top !== rowTop) style.top = rowTop;
      if (scrolling && sameLength && index < commonPrefixLength) continue;
      // Newly bound rows were already synchronized by TreeRowView.bind.
      if (index < commonPrefixLength) child.treeRowView.sync();
      // Not only on creation: every stylesheet that arrives during startup
      // re-measures the row grid, and a mounted sticky copy must follow it the
      // way renderVisibleRows refreshes real rows. A copy trusting the height
      // it was born with ends up a stale band over rows laid out on the new
      // grid, and the whole stack below it lands offset.
      const rowHeight = `${entry.height}px`;
      const depth = String(entry.depth);
      const zIndex = String(entries.length - index);
      if (style.height !== rowHeight) style.height = rowHeight;
      if (style.getPropertyValue("--tree-view-depth") !== depth)
        style.setProperty("--tree-view-depth", depth);
      if (style.clipPath) style.clipPath = "";
      if (style.zIndex !== zIndex) style.zIndex = zIndex;
    }

    const contentHeight = this.rowTops?.at(-1) ?? 0;
    const boundaryOffset = this.scrollPosition.top + height;
    const selectionContinuesBelow =
      entries.length > 0 &&
      this.selectedEntries.has(entries.at(-1)) &&
      boundaryOffset < contentHeight &&
      this.selectedEntries.has(this.visibleRows[this.indexAtOffset(boundaryOffset)]);
    this.stickyHeaderList.classList.toggle("selection-continues-below", selectionContinuesBelow);

    const hidden = entries.length === 0;
    if (this.stickyHeaderLayer.hidden !== hidden) this.stickyHeaderLayer.hidden = hidden;
    const stackHeight = hidden ? "" : `${height}px`;
    if (this.stickyHeaderList.style.height !== stackHeight)
      this.stickyHeaderList.style.height = stackHeight;
  }

  clearStickyHeaderViews() {
    for (const child of Array.from(this.stickyHeaderList.children)) {
      child.treeRowView?.destroy();
    }
    this.stickyHeaderList.replaceChildren();
    this.stickyHeaderEntries = [];
    this.pinnedStack = null;
  }

  registerTreeEntry(entry) {
    this.treeEntries.add(entry);
    // Ordinary files already have a slot in their directory. Keep only the
    // entries that can match outside that slot in registration order. A
    // synchronous reload may still be resolving real paths asynchronously.
    if (
      entry.directory ||
      entry.section ||
      entry.file.symlink ||
      !entry.parent?.directory?.listingOrder
    ) {
      this.pathCandidates.add(entry);
    } else if (entry.file.realPath !== entry.file.path) {
      // A linked folder or Windows short path can give every ordinary
      // file a second spelling. They still share the same basename index.
      this.aliasParents.add(entry.parent);
    }
    if (entry.directory && !entry.section) {
      const key = entry.getPath();
      const owner = this.projectDirectories.get(key);
      if (!owner) this.projectDirectories.set(key, entry);
      else if (owner instanceof Set) owner.add(entry);
      else if (owner !== entry) this.projectDirectories.set(key, new Set([owner, entry]));
    }
    return entry;
  }

  unregisterTreeEntry(entry, reconcileSelection = false) {
    if (this.pendingRevealBranch?.entry === entry) this.pendingRevealBranch = null;
    entry.restoringExpansion?.cancel();
    if (entry.preparedListing) {
      entry.preparedListing.discard?.();
      entry.preparedListing = null;
    }
    if (entry.children.length) {
      for (const child of entry.children.slice())
        this.unregisterTreeEntry(child, reconcileSelection);
      entry.children = [];
    }

    const rowView = this.rowViews.get(entry);
    if (this.dragLayout && this.visibleRows[entry.index] === entry) {
      this.dragLayout.retire(entry);
      reconcileSelection = true;
    } else if (rowView) this.destroyRowView(entry, rowView);
    // A listing replaces all of its rows together. Keep the selection until
    // both sides of a rename and the surviving ancestors are known.
    // Publish once with the completed projection, never once per removed
    // descendant (each snapshot sorts and copies the surviving selection).
    if (!reconcileSelection) this.selectedEntries.delete(entry);
    if (!reconcileSelection && this.lastFocusedEntry === entry) this.lastFocusedEntry = null;
    entry.subscriptions?.dispose();
    entry.subscriptions = null;
    this.treeEntries.delete(entry);
    this.pathCandidates.delete(entry);
    if (entry.directory && !entry.section) {
      this.aliasParents.delete(entry);
      const key = entry.getPath();
      const owner = this.projectDirectories.get(key);
      if (owner === entry) this.projectDirectories.delete(key);
      else if (owner instanceof Set && owner.delete(entry) && owner.size === 1)
        this.projectDirectories.set(key, owner.values().next().value);
    }
  }

  createDirectoryTreeEntry(
    directory,
    parent = null,
    { projectRoot = false, special = false, section = null, entryClassName = null } = {},
  ) {
    const entry = new TreeEntry(this, {
      item: directory,
      kind: "directory",
      parent,
      projectRoot,
      special,
      section: section ?? parent?.section ?? null,
      entryClassName: entryClassName ?? parent?.entryClassName ?? null,
    });
    return this.registerDirectoryEntry(entry);
  }

  registerDirectoryEntry(entry) {
    const { directory, parent } = entry;
    const shouldExpand = directory.expansionState.isExpanded;
    directory.prepareView = (models, order, isCurrent, onDiscard) =>
      this.prepareDirectoryListing(entry, models, order, isCurrent, onDiscard);
    entry.subscriptions = new CompositeDisposable(
      new Disposable(() => {
        directory.prepareView = null;
      }),
      // The entry already owns both the ordinary row and any pinned copy.
      // A Git colour change affects neither selection nor sticky geometry.
      directory.onDidStatusChange(() => entry.syncViews()),
      directory.onDidChangeEntries((change) => this.applyDirectoryListing(entry, change)),
      directory.onDidChangeVisibility(() => {
        if (lumine.config.get("tree-view.hideVcsIgnoredFiles")) this.scheduleVisibilityRefresh();
      }),
    );
    this.registerTreeEntry(entry);

    if (shouldExpand && !parent?.restoringExpansion) {
      Promise.resolve()
        .then(() => {
          if (this.treeEntries.has(entry) && !this.isEntryFiltered(entry)) return entry.expand();
        })
        .catch((error) => console.error("Unable to expand tree directory", error));
    }
    return entry;
  }

  createFileTreeEntry(
    file,
    parent,
    { special = false, section = null, entryClassName = null, exists = true } = {},
  ) {
    const entry = new TreeEntry(this, {
      item: file,
      kind: "file",
      parent,
      special,
      section: section ?? parent?.section ?? null,
      entryClassName: entryClassName ?? parent?.entryClassName ?? null,
      exists,
    });
    return this.registerTreeEntry(entry);
  }

  // Stage new logical rows off-tree. Neither path lookups nor keyboard
  // navigation can reach them until the directory commits its model map.
  async prepareDirectoryListing(parent, models, order, isCurrent, onDiscard) {
    const children = [];
    const additions = [];
    const visible = [];
    let hasDirectories = false;
    const filters = new Map();
    const revision = this.filterRevision;
    for (const model of models.values()) {
      const pause = listingBudget.pauseIfNeeded();
      if (pause) {
        await pause;
        if (!isCurrent()) return;
      }
      let child = parent.children[model.indexInParentDirectory];
      if (child?.item !== model) {
        // A synchronous reload may have used insertion slots from a different
        // ordering. The ordinary change handler still owns those children.
        if (parent.directory.entries.get(model.name) === model) return;
        child = new TreeEntry(this, {
          item: model,
          kind: model instanceof Directory ? "directory" : "file",
          parent,
          section: parent.section,
          entryClassName: parent.entryClassName,
        });
        additions.push(child);
      }
      children.push(child);
      if (child.kind === "directory") hasDirectories = true;
      if (!this.isChildFiltered(child, filters)) visible.push(child);
    }
    if (
      order.sortByExtension &&
      !order.sortFoldersBeforeFiles &&
      visible.length < children.length &&
      children.some((child) => child.kind !== children[0].kind)
    ) {
      // Removing folders can change which slots belong to files.
      await sortEntriesAsync(visible, order, isCurrent);
      if (!isCurrent()) return;
    }
    let discard;
    if (
      !this.dockSuspended &&
      !parent.children.length &&
      TreeRowWindow.needed(visible.length) &&
      this.list.isConnected
    ) {
      const window = this.rowWindow ?? (this.pendingRowWindow ??= new TreeRowWindow(this));
      discard = await window.prepareWidths(visible, isCurrent, onDiscard);
    }
    return { children, additions, visible, hasDirectories, revision, order, discard };
  }

  replaceFileRows(parent, added, removed) {
    if (
      this.dragLayout ||
      parent.section ||
      parent.preparedListing ||
      this.isAwaitingBranchPresentation(parent) ||
      !added.length ||
      added.length !== removed.size
    )
      return false;

    // Validate the entire batch before touching any live rows. An old
    // synchronous insertion slot or a visibility change needs projection.
    const replacements = [];
    const filters = new Map();
    for (const file of added) {
      const previous = parent.children[file.indexInParentDirectory];
      if (
        file instanceof Directory ||
        file.symlink ||
        !previous?.file ||
        previous.file.symlink ||
        previous.renameTarget ||
        !removed.has(previous.file) ||
        previous.getPath() !== file.path ||
        this.visibleRows[previous.index] !== previous
      )
        return false;
      const entry = new TreeEntry(this, { item: file, kind: "file", parent });
      if (this.isChildFiltered(entry, filters)) return false;
      replacements.push({ previous, entry });
    }

    for (const { previous, entry } of replacements) {
      const view = this.rowViews.get(previous);
      if (view) this.rowViews.delete(previous);
      this.unregisterTreeEntry(previous, true);
      this.registerTreeEntry(entry);
      parent.children[entry.file.indexInParentDirectory] = entry;
      entry.index = previous.index;
      entry.top = previous.top;
      entry.height = previous.height;
      entry.positionInSet = previous.positionInSet;
      entry.setSize = previous.setSize;
      entry.subtreeEndIndex = previous.subtreeEndIndex;
      this.visibleRows[entry.index] = entry;
      previous.index = -1;
      this.rowWindow?.replaceEntry(previous, entry);
      if (this.selectedEntries.delete(previous)) this.selectedEntries.add(entry);
      if (this.lastFocusedEntry === previous) this.lastFocusedEntry = entry;
      if (view) {
        view.attachEntry(entry);
        this.rowViews.set(entry, view);
        view.sync();
      }
    }
    return true;
  }

  applyDirectoryListing(parent, { added, removed, batch, prepared, sameSlots }) {
    if (sameSlots && this.replaceFileRows(parent, added, removed)) return;
    parent.preparedListing?.discard?.();
    parent.preparedListing = prepared;
    let savedViews;
    if (removed.size) {
      const survivors = prepared ? null : [];
      for (const entry of parent.children) {
        if (!removed.has(entry.item)) {
          survivors?.push(entry);
          continue;
        }
        // An atomic save replaces the model. Keep the mounted file row,
        // label and icon connected while handing off to the new identity.
        // Drag targets must instead retire with their original entry.
        if (!this.dragLayout && entry.file && !entry.renameTarget && added.length) {
          const view = this.rowViews.get(entry);
          const replacement = view && parent.directory.entries.get(entry.name);
          if (
            replacement &&
            !(replacement instanceof Directory) &&
            replacement.path === entry.getPath() &&
            replacement.symlink === entry.file.symlink
          ) {
            (savedViews ??= new Map()).set(replacement, view);
            this.rowViews.delete(entry);
          }
        }
        this.unregisterTreeEntry(entry, true);
      }
      if (survivors) parent.children = survivors;
    }
    if (prepared) {
      parent.children = prepared.children;
      for (const entry of prepared.additions) {
        if (entry.directory) this.registerDirectoryEntry(entry);
        else this.registerTreeEntry(entry);
      }
    } else {
      for (const item of added) {
        const entry =
          item instanceof Directory
            ? this.createDirectoryTreeEntry(item, parent)
            : this.createFileTreeEntry(item, parent);
        const index = Math.min(
          item.indexInParentDirectory ?? parent.children.length,
          parent.children.length,
        );
        parent.children.splice(index, 0, entry);
      }
    }
    if (savedViews) {
      for (const [file, view] of savedViews) {
        const entry = parent.children[file.indexInParentDirectory];
        if (entry?.file === file) {
          view.attachEntry(entry);
          this.rowViews.set(entry, view);
        } else view.destroy();
      }
    }
    if (!this.isAwaitingBranchPresentation(parent)) {
      if (batch) this.scheduleVisibilityRefresh(true);
      else this.rebuildVisibleRows();
    }

    // Only a newly formed single-directory chain needs resquashing. An
    // ordinary removal (especially in a project root) stays in this listing.
    if (
      removed.size &&
      !parent.projectRoot &&
      !parent.section &&
      parent.children.length === 1 &&
      parent.children[0].kind === "directory" &&
      lumine.config.get("tree-view.squashDirectoryNames")
    ) {
      queueMicrotask(() => {
        if (this.treeEntries.has(parent)) this.updateRoots();
      });
    }
  }

  isAwaitingBranchPresentation(entry) {
    for (; entry; entry = entry.parent) {
      if (entry.restoringExpansion || entry === this.pendingRevealBranch?.entry) return true;
    }
    return false;
  }

  async restoreTreeEntry(entry, isCurrent) {
    await (entry.directory.entriesLoadedPromise ?? entry.expansionPromise);
    if (!isCurrent()) return;

    // Let input and painting run between committing a wide listing and
    // projecting it. The previous rows stay mounted until restoration ends.
    if (entry.children.length >= listingBudget.LARGE_LISTING_SIZE) {
      const pause = listingBudget.pauseIfNeeded();
      if (pause) await pause;
    }

    // Prepare remembered open descendants before exposing any of this subtree.
    // Their listings can finish before their native watchers are ready.
    const restored = new Set();
    while (isCurrent()) {
      if (entry.preparedListing?.hasDirectories === false) return;
      const children = entry.children.filter(
        (child) =>
          child.kind === "directory" &&
          child.directory?.expansionState?.isExpanded &&
          !this.isEntryFiltered(child) &&
          !restored.has(child),
      );
      if (children.length === 0) return;
      await Promise.all(
        children.map((child) => {
          restored.add(child);
          const expansion = child.expand();
          expansion.catch((error) => console.error("Unable to expand tree directory", error));
          return child.entriesLoadedPromise ?? expansion;
        }),
      );
    }
  }

  expandTreeEntry(entry, isRecursive = false) {
    if (!isRecursive) return this.expandBranch(entry, false);
    // Let long walks show progress, but never rebuild the same tree for
    // every sibling that finishes before the next paint. Flush at command
    // completion even if the window did not receive an animation callback.
    const owner = !entry?.parent?.expandingRecursively;
    if (entry) entry.expandingRecursively = (entry.expandingRecursively ?? 0) + 1;
    return this.expandBranch(entry, true).finally(() => {
      if (entry) entry.expandingRecursively--;
      if (owner && this.expansionFrame?.pending) this.refreshVisibility({ fromListing: true });
    });
  }

  async expandBranch(entry, isRecursive) {
    if (!entry || entry.kind !== "directory") return;
    if (entry.retired || this.isEntryFiltered(entry)) return;
    if (entry.specialRoot) return entry.section.expand();
    if (!entry.directory?.expand) return Promise.resolve();
    const generation = entry.directory.expansionGeneration || 0;

    if (!entry.isExpanded) {
      entry.isExpanded = true;
      entry.syncViews();
      const restoration = {};
      const cancellation = new Promise((resolve) => {
        restoration.cancel = resolve;
      });
      entry.restoringExpansion = restoration;
      entry.expansionPromise = entry.directory.expand();
      const isCurrent = () =>
        entry.isExpanded &&
        !entry.directory.destroyed &&
        this.treeEntries.has(entry) &&
        generation === (entry.directory.expansionGeneration || 0) &&
        entry.restoringExpansion === restoration;
      entry.entriesLoadedPromise = Promise.race([
        this.restoreTreeEntry(entry, isCurrent),
        cancellation,
      ]).finally(() => {
        if (entry.restoringExpansion !== restoration) return;
        const current = isCurrent();
        entry.restoringExpansion = null;
        if (!current || this.isAwaitingBranchPresentation(entry)) return;
        // The viewport is covered until all initial project listings arrive.
        // Avoid projecting every previously loaded root for each new one.
        if (entry.projectRoot && this.collectingRoots) this.rootRowsPending = true;
        else if (isRecursive && this.expansionFrame) {
          this.expansionFrame.schedule(this.element.ownerDocument.defaultView, () =>
            this.refreshVisibility({ fromListing: true }),
          );
        } else this.refreshVisibility({ fromListing: true });
      });
    }

    const expansion = entry.expansionPromise;
    if (expansion) {
      try {
        await Promise.all([expansion, entry.entriesLoadedPromise]);
      } finally {
        if (entry.expansionPromise === expansion) entry.expansionPromise = null;
      }
    }
    const isCurrent = () =>
      entry.isExpanded &&
      !entry.directory.destroyed &&
      this.treeEntries.has(entry) &&
      generation === (entry.directory.expansionGeneration || 0);
    if (!isCurrent()) return;

    if (isRecursive) {
      // Leaf directories can be fully listed well before their native
      // watchers report readiness. Keep discovery in order, but share the
      // wait across a bounded group. Drain it before descending further.
      const pending = [];
      for (const child of entry.children.slice()) {
        if (!isCurrent()) break;
        if (child.kind !== "directory" || this.isEntryFiltered(child) || unsafeRecursiveLink(child))
          continue;
        const opening = child.expand(true);
        opening.catch(() => {});
        pending.push(opening);
        if (child.entriesLoadedPromise) await child.entriesLoadedPromise;
        if (
          !child.entriesLoadedPromise ||
          pending.length >= WATCHER_BATCH_SIZE ||
          child.children.some((item) => item.kind === "directory")
        ) {
          await Promise.all(pending);
          pending.length = 0;
        }
      }
      await Promise.all(pending);
    }
  }

  collapseTreeEntry(entry, isRecursive = false) {
    if (!this.collapseBranch(entry, isRecursive)) return;
    if (!this.selectedEntries.size) this.selectEntry(entry);
    this.rebuildVisibleRows();
  }

  collapseBranch(entry, isRecursive) {
    if (!entry || entry.kind !== "directory") return;
    if (entry.retired) return;
    if (entry.specialRoot) return entry.section.collapse();
    if (!entry.directory?.collapse || !entry.isExpanded) return;
    if (this.pendingRevealBranch?.entry === entry) this.pendingRevealBranch = null;

    if (isRecursive) {
      for (const child of entry.children) {
        if (child.kind === "directory") this.collapseBranch(child, true);
      }
    }

    for (const child of entry.children) this.unregisterTreeEntry(child);
    entry.preparedListing?.discard?.();
    entry.preparedListing = null;
    entry.restoringExpansion?.cancel();
    entry.restoringExpansion = null;
    entry.children = [];
    entry.isExpanded = false;
    entry.directory.collapse();
    entry.syncViews();

    return true;
  }

  reloadTreeEntry(entry) {
    if (!entry || entry.kind !== "directory") return;
    if (entry.specialRoot) return entry.section.refresh();
    entry.directory?.reload?.();
  }

  // Filesystem models retain their children. Hiding a path changes only this
  // projection, so it cannot empty the list while another disk scan is pending.
  isChildFiltered(entry, filters = new Map()) {
    const parent = entry.parent;
    // Project roots and explicitly pinned paths keep their own identity.
    if (!parent?.directory || parent.specialRoot || entry.projectRoot || entry.specialRoot)
      return false;
    let filter = filters.get(parent);
    if (!filter) {
      filter = createDirectoryFilter(
        parent.directory.path,
        parent.directory.ignoredNames,
        repositoryStatusObserver,
      );
      filters.set(parent, filter);
    }
    return filter(entry.item?.sourcePath ?? entry.getPath(), entry.item);
  }

  isEntryFiltered(entry) {
    const filters = new Map();
    for (; entry; entry = entry.parent) {
      if (this.isChildFiltered(entry, filters)) return true;
    }
    return false;
  }

  visibleChildren(entry, filters = new Map(), sorting = readSortingOptions(), changedModels) {
    const prepared = entry.preparedListing;
    if (
      prepared &&
      prepared.revision === this.filterRevision &&
      sameSortingOptions(prepared.order, sorting)
    )
      return prepared.visible;
    let children;
    if (!filters) children = entry.children;
    else if (changedModels) {
      children = entry.children.filter((child) =>
        changedModels.has(child.item) ? !this.isChildFiltered(child, filters) : child.index >= 0,
      );
    } else children = entry.children.filter((child) => !this.isChildFiltered(child, filters));
    // Section owners author the order of their pinned paths.
    if (!entry.directory || entry.specialRoot) return children;
    // The async listing already sorted these entries. Filtering preserves
    // that order except when files are sorted around fixed directory slots.
    const order = entry.directory.listingOrder;
    const fixedSlots = sorting.sortByExtension && sorting.sortFoldersBeforeFiles === false;
    if (
      order &&
      sameSortingOptions(order, sorting) &&
      entry.children.every(
        (child, index) =>
          (!fixedSlots || child.kind === entry.children[0].kind) &&
          child.item.indexInParentDirectory === index &&
          child.name === child.item.name,
      )
    )
      return children;
    // Sorting is in-place. Preserve the directory's indexed model slots.
    return sortEntries(children === entry.children ? children.slice() : children, sorting);
  }

  scheduleVisibilityRefresh(fromListing = false, changedModels) {
    if (!fromListing) this.filterRevision = (this.filterRevision ?? 0) + 1;
    if (this.destroyed) return;
    if (this.visibilityRefreshQueued) {
      if (!changedModels) this.pendingVisibilityChanges = null;
      else if (this.pendingVisibilityChanges) {
        for (const model of changedModels) this.pendingVisibilityChanges.add(model);
      }
      return;
    }
    this.pendingVisibilityChanges = changedModels && new Set(changedModels);
    this.visibilityRefreshQueued = true;
    queueMicrotask(() => {
      this.visibilityRefreshQueued = false;
      const changedModels = this.pendingVisibilityChanges;
      this.pendingVisibilityChanges = null;
      if (!this.destroyed) this.refreshVisibility({ fromListing: true, changedModels });
    });
  }

  refreshVisibility({ ignoredNamesChanged = false, fromListing = false, changedModels } = {}) {
    if (this.destroyed) return;
    if (!fromListing) this.filterRevision = (this.filterRevision ?? 0) + 1;
    if (ignoredNamesChanged) {
      const matcher = lumine.project.compileIgnoredNames();
      for (const entry of this.treeEntries) {
        const item = entry.item;
        if (item?.ignoredNames) item.ignoredNames.matcher = matcher;
      }
      for (const entry of this.treeEntries) {
        const item = entry.item;
        const ignoredNames = item?.ignoredNames ?? entry.parent?.directory?.ignoredNames;
        if (item && ignoredNames) {
          item.ignoredByName = ignoredNames.matches(item.sourcePath ?? item.path);
        } else if (entry.kind === "file" && entry.special) {
          // Pinned files have no Directory parent with a shared matcher.
          item.ignoredByName = matcher.matches(path.basename(item.path));
        }
      }
    }
    const toRestore = [];
    this.rebuildVisibleRows({ changedModels, toRestore });
    if (this.dragLayout) return;
    // A remembered-open directory may have been filtered before its first
    // listing. Restore it only once it and its parent become visible.
    for (const entry of toRestore) {
      if (
        this.visibleRows[entry.index] === entry &&
        !entry.isExpanded &&
        !this.isEntryFiltered(entry)
      ) {
        entry.expand().catch((error) => console.error("Unable to expand tree directory", error));
      }
    }
  }

  reconcileSelection(visible) {
    const hidden = Array.from(this.selectedEntries).filter(
      (entry) =>
        !this.treeEntries.has(entry) ||
        ((visible === this.treeEntries || !visible.has(entry)) && this.isEntryFiltered(entry)),
    );
    if (hidden.length === 0) return;
    let previousFocus = this.lastFocusedEntry;
    const replacements = new Map();
    for (const entry of hidden) {
      this.selectedEntries.delete(entry);
      entry.syncViews();
      // Saves and replacements of pinned placeholders can exchange a
      // file for another identity at the same path.
      const saved =
        entry.kind === "file" &&
        (entry.special || entry.parent?.directory?.entries?.has(entry.name));
      if ((entry.renameTarget || saved) && !this.treeEntries.has(entry)) {
        const target = entry.renameTarget ?? entry.getPath();
        const parent = entry.parent;
        let replacement = parent && indexedChild(parent, path.basename(target));
        if (!replacement || replacement.getPath() !== target || replacement.kind !== entry.kind) {
          // Pinned, squashed and synchronously reloaded siblings can lack a
          // valid insertion slot. Scan each affected parent at most once.
          let byPath = replacements.get(parent);
          if (!byPath) {
            replacements.set(parent, (byPath = new Map()));
            for (const child of parent?.children ?? []) {
              if (visible.has(child)) byPath.set(child.getPath(), child);
            }
          }
          replacement = byPath.get(target);
        }
        if (replacement?.kind === entry.kind && visible.has(replacement)) {
          this.selectedEntries.add(replacement);
          if (previousFocus === entry) previousFocus = replacement;
        }
      }
    }
    if (this.selectedEntries.size === 0) {
      let ancestor = previousFocus ?? hidden[0];
      while (ancestor && !visible.has(ancestor)) ancestor = ancestor.parent;
      if (ancestor) this.selectedEntries.add(ancestor);
    }
    this.lastFocusedEntry = this.selectedEntries.has(previousFocus)
      ? previousFocus
      : (this.selectedEntries.values().next().value ?? null);
    this.selectionGeneration = (this.selectionGeneration || 0) + 1;
  }

  rebuildVisibleRows({ preserveScroll = true, changedModels, toRestore } = {}) {
    if (!this.scroller || !this.list) return;
    if (this.expansionFrame?.pending) {
      this.expansionFrame.cancel();
      changedModels = null;
    }
    if (this.dragLayout) {
      this.dragLayout.dirty = true;
      return;
    }

    const oldRows = this.visibleRows;
    const oldTops = this.rowTops;
    const oldScrollTop = this.scrollPosition.top;
    const oldAnchorIndex = preserveScroll && oldRows.length ? this.indexAtOffset(oldScrollTop) : -1;
    const rows = [];
    const rowTops = [0];
    const stagedWidths = [];
    const filters =
      lumine.config.get("tree-view.hideVcsIgnoredFiles") ||
      lumine.config.get("tree-view.hideIgnoredNames")
        ? new Map()
        : null;
    const sorting = readSortingOptions();

    const appendEntry = (entry, depth, position, size) => {
      const wasVisible = entry.index >= 0;
      entry.depth = depth;
      entry.positionInSet = position;
      entry.setSize = size;
      entry.index = rows.length;
      entry.top = rowTops[rowTops.length - 1];
      entry.height =
        entry.projectRoot || entry.specialRoot ? this.rootRowHeight : this.regularRowHeight;
      rows.push(entry);
      rowTops.push(entry.top + entry.height);

      if (
        entry.kind === "directory" &&
        entry.isExpanded &&
        !entry.restoringExpansion &&
        entry !== this.pendingRevealBranch?.entry
      ) {
        // A new listing or a newly exposed subtree has no previous child
        // visibility to reuse. A changed directory also affects children
        // that are themselves registered in a nested repository.
        const reuse =
          changedModels &&
          wasVisible &&
          !entry.preparedListing &&
          !this.rootRowsPending &&
          !changedModels.has(entry.item);
        const children = this.visibleChildren(
          entry,
          filters,
          sorting,
          reuse ? changedModels : null,
        );
        const filesOnly = entry.preparedListing?.hasDirectories === false;
        if (entry.preparedListing?.discard) stagedWidths.push(entry.preparedListing.discard);
        entry.preparedListing = null;
        if (filesOnly) {
          // A prepared flat run has a single row pitch. Reserve its slots
          // once instead of growing both arrays and recursing per file.
          const first = rows.length;
          let top = rowTops[first];
          const height = this.regularRowHeight;
          rows.length += children.length;
          rowTops.length += children.length;
          for (let i = 0; i < children.length; i++) {
            const child = children[i];
            child.index = first + i;
            child.subtreeEndIndex = child.index + 1;
            child.depth = depth + 1;
            child.positionInSet = i + 1;
            child.setSize = children.length;
            child.height = height;
            child.top = top;
            top += height;
            rows[child.index] = child;
            rowTops[child.subtreeEndIndex] = top;
          }
        } else {
          for (let i = 0; i < children.length; i++)
            appendEntry(children[i], depth + 1, i + 1, children.length);
        }
      } else if (
        entry.kind === "directory" &&
        !entry.isExpanded &&
        entry.directory?.expansionState?.isExpanded
      ) {
        toRestore?.push(entry);
      }
      entry.subtreeEndIndex = rows.length;
    };

    const roots = [];
    for (const section of this.specialRoots) {
      const isRenderable = section.isRenderable();
      if (section.element.hidden !== !isRenderable) section.element.hidden = !isRenderable;
      if (isRenderable) roots.push(section.root);
    }
    for (const root of this.roots) roots.push(root);
    roots.forEach((root, i) => appendEntry(root, 0, i + 1, roots.length));

    for (const entry of oldRows) if (rows[entry.index] !== entry) entry.index = -1;
    this.visibleRows = rows;
    this.rowTops = rowTops;
    const empty = rows.length === 0;
    if (this.viewport.hidden !== empty) this.viewport.hidden = empty;

    const visible = { has: (entry) => rows[entry.index] === entry };
    this.reconcileSelection(visible);
    let nextScrollTop = oldScrollTop;
    if (oldAnchorIndex >= 0) {
      // Prefer the old top row, then the following surviving row, then a
      // preceding one. Keep that row at its previous viewport offset.
      let anchorIndex = oldAnchorIndex;
      while (anchorIndex < oldRows.length && !visible.has(oldRows[anchorIndex])) anchorIndex++;
      if (anchorIndex === oldRows.length) {
        anchorIndex = oldAnchorIndex - 1;
        while (anchorIndex >= 0 && !visible.has(oldRows[anchorIndex])) anchorIndex--;
      }
      if (anchorIndex >= 0) {
        const oldOffset = oldTops[anchorIndex] - oldScrollTop;
        const wasInViewport = oldOffset >= 0 && oldOffset < this.getContentViewportHeight();
        const offset =
          anchorIndex === oldAnchorIndex || wasInViewport
            ? oldScrollTop - oldTops[anchorIndex]
            : oldScrollTop - oldTops[oldAnchorIndex];
        nextScrollTop = oldRows[anchorIndex].top + offset;
      }
    }

    // Commit DOM before assigning scrollTop: newly shown rows can increase the
    // range, and assigning against the old shorter DOM silently clamps it away.
    if (this.dockSuspended) this.rowsPending = true;
    else this.renderVisibleRows(Math.min(nextScrollTop, this.maxScrollTop()));
    for (const discard of stagedWidths) discard();
    this.setScrollTop(nextScrollTop);
    this.updateSelectionSnapshot();
    // Paint the headers once, at the restored offset.
    this.updateStickyHeaderOverlay();
  }

  measureRowHeights() {
    if (!this.rowMetrics?.isConnected) return false;

    const regularHeight = this.regularRowMetricsProbe.getBoundingClientRect().height;
    const rootHeight = this.rootHeaderMetricsProbe.getBoundingClientRect().height;

    const nextRegularHeight = regularHeight || this.regularRowHeight;
    const nextRootHeight = rootHeight || this.rootRowHeight;
    const changed =
      nextRegularHeight !== this.regularRowHeight || nextRootHeight !== this.rootRowHeight;
    if (changed) {
      this.regularRowHeight = nextRegularHeight;
      this.rootRowHeight = nextRootHeight;
    }
    return changed;
  }

  indexAtOffset(offset) {
    if (this.visibleRows.length === 0) return 0;
    return Math.min(
      ListGeometry.indexAtOffset(this.rowTops, Math.max(0, offset)),
      this.visibleRows.length - 1,
    );
  }

  updateRowWindow() {
    const rows = this.rowWindow?.range(this.scrollPosition.top);
    if (rows) this.renderRowRange(rows, false);
  }

  renderVisibleRows(top = this.scrollPosition.top) {
    if (TreeRowWindow.needed(this.visibleRows.length, Boolean(this.rowWindow))) {
      this.rowWindow ??= this.pendingRowWindow ?? new TreeRowWindow(this);
      this.pendingRowWindow = null;
      this.rowWindow.layout();
    } else if (this.rowWindow) {
      this.rowWindow.dispose();
      this.rowWindow = null;
    }
    if (!this.scroller || this.visibleRows.length === 0) {
      this.destroyRowViews();
      this.contentWidth = 0;
      return;
    }

    this.renderRowRange(this.rowWindow?.range(top, true) ?? this.visibleRows, true);

    // Measure only before the first observer delivery. Further rebuilds
    // consume the metrics delivered after layout, off the input task.
    if (!this.viewportMetricsFresh) {
      this.contentWidth = Math.ceil(this.list.getBoundingClientRect().width);
      this.scrollportWidth = this.scroller.clientWidth;
      this.scrollportHeight = this.scroller.clientHeight;
      this.updateRowWindow();
    }
  }

  renderRowRange(rows, rebuild) {
    const rowWindow = this.rowWindow;
    let retained = false;
    for (const [entry, view] of this.rowViews) {
      if (this.visibleRows[entry.index] !== entry) {
        this.destroyRowView(entry, view);
      } else if (rowWindow && (entry.index < rowWindow.start || entry.index >= rowWindow.end)) {
        if (rowWindow.retain(entry, view.element)) {
          rows.push(entry);
          retained = true;
        } else this.destroyRowView(entry, view);
      }
    }
    if (retained) rows.sort((a, b) => a.index - b.index);

    const viewsByParent = new Map();
    for (const entry of rows) {
      let view = this.rowViews.get(entry);
      const entering = !view;
      if (!view) {
        view = new TreeRowView(this, entry.kind);
        view.bind(entry);
        this.rowViews.set(entry, view);
      } else if (rebuild) {
        const height = `${entry.height}px`;
        if (view.element.style.height !== height) view.element.style.height = height;
        const depth = `${entry.depth}`;
        if (view.element.style.getPropertyValue("--tree-view-depth") !== depth) {
          view.element.style.setProperty("--tree-view-depth", depth);
        }
        view.sync();
      }
      if (entering || rebuild) {
        const top = rowWindow ? entry.top + "px" : "";
        if (view.element.style.top !== top) view.element.style.top = top;
        // A windowed tree exposes only part of each sibling set to AT.
        if (entry.positionInSet && view.element.ariaPosInSet !== String(entry.positionInSet))
          view.element.ariaPosInSet = String(entry.positionInSet);
        if (entry.setSize && view.element.ariaSetSize !== String(entry.setSize))
          view.element.ariaSetSize = String(entry.setSize);
      }

      const parent = entry.section ? entry.section.element : this.list;
      let views = viewsByParent.get(parent);
      if (!views) viewsByParent.set(parent, (views = []));
      views.push(view);
    }

    for (const [parent, views] of viewsByParent) {
      let reference = parent.firstElementChild;
      if (parent === this.list) {
        while (reference && !reference.classList.contains("tree-view-row"))
          reference = reference.nextElementSibling;
      }
      // Publish a contiguous refill as one change. Existing rows can own
      // input focus, a drag or a context menu, so leave those connected.
      let batch;
      for (const { element } of views) {
        if (!element.parentNode) {
          batch ??= parent.ownerDocument.createDocumentFragment();
          batch.appendChild(element);
          continue;
        }
        if (batch) {
          parent.insertBefore(batch, reference);
          batch = null;
        }
        if (element === reference) reference = reference.nextElementSibling;
        else if (element.parentNode === parent && parent.isConnected && parent.moveBefore)
          parent.moveBefore(element, reference);
        else parent.insertBefore(element, reference);
      }
      if (batch) parent.insertBefore(batch, reference);
    }
  }

  destroyRowView(entry, view) {
    if (this.rowViews.get(entry) === view) this.rowViews.delete(entry);
    view.destroy();
  }

  destroyRowViews() {
    this.pendingRowWindow?.dispose();
    this.pendingRowWindow = null;
    this.rowWindow?.dispose();
    this.rowWindow = null;
    for (const [entry, view] of Array.from(this.rowViews)) {
      this.destroyRowView(entry, view);
    }
  }

  treeEntryForElement(element) {
    return element?.closest?.(".entry, .tree-view-sticky-header")?.treeEntry ?? null;
  }

  getEntryForTarget(target) {
    const element = target?.nodeType === 1 ? target : target?.parentElement;
    if (this.destroyed || !element || !this.element.contains(element)) return null;

    const entry = this.treeEntryForElement(element);
    if (entry?.treeView !== this) return null;
    if (entry.specialRoot) return { path: null, kind: "synthetic-root" };

    const path = entry.getPath();
    return path ? { path, kind: entry.kind } : null;
  }

  elementForTreeEntry(entry) {
    return this.rowViews.get(entry)?.element ?? null;
  }

  treeEntryForPath(entryPath) {
    if (typeof entryPath !== "string" || !entryPath) return null;
    // Most tab switches name a file in an open directory. Look it up
    // without scanning siblings or indexing every file a second time.
    // Overlapping project roots, symlinks, filtered or missing paths and
    // pinned copies retain the usual precedence in the fallback below.
    const parent = this.projectDirectories?.get(path.dirname(entryPath));
    const name = path.basename(entryPath);
    let candidates = this.pathCandidates ?? this.treeEntries;
    if (parent && !(parent instanceof Set)) {
      const entry = indexedChild(parent, name);
      if (
        entry?.kind === "file" &&
        entry.getPath() === entryPath &&
        this.treeEntries.has(entry) &&
        !this.isEntryFiltered(entry)
      )
        return entry;
      if (!entry && parent.directory.entries.has(name)) candidates = this.treeEntries;
    } else if (parent) candidates = this.treeEntries;
    // A real-path hit can compete with links in other roots. Resolve ties
    // in the original registration order, including stale insertion slots.
    for (const directory of this.aliasParents ?? []) {
      if (directory.directory.entries.get(name)?.realPath === entryPath) {
        candidates = this.treeEntries;
        break;
      }
    }
    let sectionMatchEntry = null;
    let realPathMatchEntry = null;
    let bestMatchEntry = null;
    let bestMatchLength = 0;
    for (const entry of candidates) {
      const currentPath = entry.getPath();
      // A path pinned in a root section also lives under a project folder, and
      // the project copy is the one to reveal, expand and scroll to.
      if (currentPath === entryPath) {
        if (this.isEntryFiltered(entry)) continue;
        if (!entry.section) return entry;
        sectionMatchEntry ??= entry;
        continue;
      }
      const realPathMatches =
        realPathMatchEntry == null && !entry.section && entry.isPathEqual(entryPath);
      const isCloserAncestor =
        currentPath.length > bestMatchLength && !entry.section && entry.contains(entryPath);
      // Only a matching path needs the ignore policies of its ancestors.
      if ((!realPathMatches && !isCloserAncestor) || this.isEntryFiltered(entry)) continue;
      if (realPathMatches) realPathMatchEntry = entry;
      if (isCloserAncestor) {
        bestMatchEntry = entry;
        bestMatchLength = currentPath.length;
      }
    }
    return realPathMatchEntry ?? bestMatchEntry ?? sectionMatchEntry;
  }

  // `getDefaultLocation` is the hook the workspace asks when it opens an item,
  // so the setting has to be spelled here to have any effect at all.
  getDefaultLocation() {
    return treeViewDockPlacement.getDefaultLocation();
  }

  getDefaultVisibility() {
    return treeViewDockPlacement.getDefaultVisibility();
  }

  getAllowedLocations() {
    return this.getDefaultLocation() === "left" ? ["left", "right"] : ["right", "left"];
  }

  isPersistentDockItem() {
    return true;
  }

  getPreferredWidth() {
    return Math.max(this.contentWidth, this.scroller.scrollWidth);
  }

  onDirectoryCreated(callback) {
    return this.emitter.on("directory-created", callback);
  }

  onEntryCopied(callback) {
    return this.emitter.on("entry-copied", callback);
  }

  onWillDeleteEntry(callback) {
    return this.emitter.on("will-delete-entry", callback);
  }

  onEntryDeleted(callback) {
    return this.emitter.on("entry-deleted", callback);
  }

  onDeleteEntryFailed(callback) {
    return this.emitter.on("delete-entry-failed", callback);
  }

  onWillMoveEntry(callback) {
    return this.emitter.on("will-move-entry", callback);
  }

  onEntryMoved(callback) {
    return this.emitter.on("entry-moved", callback);
  }

  onMoveEntryFailed(callback) {
    return this.emitter.on("move-entry-failed", callback);
  }

  onFileCreated(callback) {
    return this.emitter.on("file-created", callback);
  }

  setHoveredRow(row) {
    if (this.hoveredRow === row) return;
    this.hoveredRow?.removeAttribute("data-tree-hover");
    this.hoveredRow = row;
    row?.setAttribute("data-tree-hover", "");
  }

  handleEvents() {
    // Scrolling can retarget the pointer before the scroll event arrives.
    // Keep the original row, including a pinned copy, until the pointer moves.
    let pointerX, pointerY;
    const trackRow = (event) => {
      if (event.pointerType === "touch") return;
      if (event.clientX === pointerX && event.clientY === pointerY) return;
      pointerX = event.clientX;
      pointerY = event.clientY;
      this.setHoveredRow(event.target.closest(".tree-view-row, .tree-view-sticky-header-row"));
    };
    this.viewport.addEventListener("pointerover", trackRow);
    this.viewport.addEventListener("pointermove", trackRow);
    this.viewport.addEventListener("pointerleave", (event) => {
      if (event.pointerType === "touch") return;
      pointerX = pointerY = null;
      this.setHoveredRow(null);
    });

    this.scroller.addEventListener(
      "scroll",
      () => {
        if (this.dockSuspended || this.restoreDockScroll) return;
        // Thumb drags, scrollIntoView and keyboard steps also move the port.
        this.didScroll(this.scroller.scrollTop, this.scroller.scrollLeft);
      },
      { passive: true },
    );

    this.element.addEventListener("click", (e) => {
      if (
        openingActionForMouseEvent(e, this.treeEntryForElement(e.target)) ||
        !(e.shiftKey || e.metaKey || e.ctrlKey)
      ) {
        return this.entryClicked(e);
      }
    });

    this.element.addEventListener("mousedown", (e) => this.onMouseDown(e));
    this.element.addEventListener("mouseup", (e) => this.onMouseUp(e));
    this.element.addEventListener("focusout", () => {
      const view = this.addProjectsView;
      if (!view || this.destroyed) return;
      const document = this.element.ownerDocument;
      this.focusOutFrame.schedule(document.defaultView, () => {
        if (
          this.element.ownerDocument === document &&
          !this.element.contains(document.activeElement)
        )
          view.clearSelection();
      });
    });
    this.element.addEventListener("dragstart", (e) => {
      this.dragLayout?.finish();
      this.onDragStart(e);
      if (this.dragSource) this.dragLayout = new DragLayout(this, e);
    });
    this.element.addEventListener("dragenter", (e) => this.onDragEnter(e));
    this.element.addEventListener("dragleave", (e) => this.onDragLeave(e));
    this.element.addEventListener("dragover", (e) => this.onDragOver(e));
    this.element.addEventListener("drop", (e) => {
      // Read the exact target and protected transfer data before releasing
      // the projection. Never hold the layout for the duration of a copy.
      try {
        this.onDrop(e).catch((error) => console.error("Unable to drop tree entries", error));
      } finally {
        this.dragLayout?.finish();
      }
    });
    this.element.addEventListener("dragend", () => {
      this.dragLayout?.finish();
      this.dragSource = null;
      this.setDropTargetRow(null);
    });

    const commandDisposable = lumine.commands.add(this.element, {
      "core:move-up": (e) => this.moveUp(e),
      "core:move-down": (e) => this.moveDown(e),
      "core:select-up": (e) => this.extendSelection(-1, e),
      "core:select-down": (e) => this.extendSelection(1, e),
      "core:select-all": () => this.selectAll(),
      "core:page-up": (e) => this.pageUp(e),
      "core:page-down": (e) => this.pageDown(e),
      "core:move-to-top": (e) => this.scrollToTop(e),
      "core:move-to-bottom": (e) => this.scrollToBottom(e),

      "tree-view:expand-item": {
        description: "Expand the selected folder.",
        didDispatch: () => this.expandDirectory(),
      },
      "tree-view:recursive-expand-directory": {
        description: "Expand the selected folder and every folder inside it.",
        didDispatch: () => {
          this.expandDirectory(true);
        },
      },
      "tree-view:collapse-directory": {
        description: "Collapse the folder holding the selection.",
        didDispatch: () => this.collapseDirectory(),
      },
      "tree-view:recursive-collapse-directory": {
        description: "Collapse the selected folder and every folder inside it.",
        didDispatch: () => {
          this.collapseDirectory(true);
        },
      },
      "tree-view:collapse-all": {
        description: "Collapse every folder in the tree.",
        didDispatch: () => this.collapseDirectory(true, true),
      },

      ...lumine.scrollbars.navigationCommands(() => this.scroller, {
        "tree-view:open-selected-entry": {
          description: "Open a file with its default opener, or expand or collapse a folder.",
          didDispatch: (event) =>
            this.openSelectedEntry(
              { pending: lumine.config.get("core.allowPendingPaneItems") },
              false,
              event,
            ),
        },
        "tree-view:open-selected-entry-right": {
          description: "Open the selected file in a pane to the right.",
          didDispatch: () => this.openSelectedEntryRight(),
        },
        "tree-view:open-selected-entry-left": {
          description: "Open the selected file in a pane to the left.",
          didDispatch: () => this.openSelectedEntryLeft(),
        },
        "tree-view:open-selected-entry-up": {
          description: "Open the selected file in a pane above.",
          didDispatch: () => this.openSelectedEntryUp(),
        },
        "tree-view:open-selected-entry-down": {
          description: "Open the selected file in a pane below.",
          didDispatch: () => this.openSelectedEntryDown(),
        },
      }),

      "tree-view:move": {
        description: "Move the selected entry to a path you type.",
        didDispatch: (event) => this.moveSelectedEntry(event),
      },
      "tree-view:copy": {
        description: "Copy the selected entries to the system clipboard.",
        didDispatch: () => this.copySelectedEntries(),
      },
      "tree-view:cut": {
        description: "Cut the selected entries to the system clipboard.",
        didDispatch: () => this.cutSelectedEntries(),
      },
      "tree-view:paste": {
        description: "Paste the clipboard entries into the selected folder.",
        didDispatch: () => this.pasteEntries(),
      },

      "tree-view:copy-full-path": {
        description: "Copy the entry's full path from the filesystem root.",
        didDispatch: () => this.copySelectedEntryPath(false),
      },
      "tree-view:copy-project-path": {
        description: "Copy the entry's path relative to its project root.",
        didDispatch: () => this.copySelectedEntryPath(true),
      },

      "tree-view:unfocus": {
        description: "Return focus to the editor, leaving the tree open.",
        didDispatch: () => this.unfocus(),
      },

      "tree-view:toggle-vcs-ignored-files": {
        description: "Show or hide the files the repository is ignoring.",
        didDispatch: () => toggleConfig(`tree-view.hideVcsIgnoredFiles`),
      },
      "tree-view:toggle-ignored-names": {
        description: "Show or hide the names the Ignored Names setting hides.",
        didDispatch: () => toggleConfig(`tree-view.hideIgnoredNames`),
      },
      "tree-view:remove-project-folder": {
        description: "Drop the selected folder from the project, leaving it on disk.",
        didDispatch: (e) => this.removeProjectFolder(e),
      },

      // Written out rather than generated over 1..9. The loop that used to
      // register these put both the name and the description past what the
      // command check can read, and a pane number is exactly the kind of thing
      // a reader wants spelled out.
      ...lumine.scrollbars.navigationCommands(() => this.scroller, {
        "tree-view:open-selected-entry-in-pane-1": {
          description: "Open the selected file in the first pane.",
          didDispatch: () => this.openSelectedEntryInPane(0),
        },
        "tree-view:open-selected-entry-in-pane-2": {
          description: "Open the selected file in the second pane.",
          didDispatch: () => this.openSelectedEntryInPane(1),
        },
        "tree-view:open-selected-entry-in-pane-3": {
          description: "Open the selected file in the third pane.",
          didDispatch: () => this.openSelectedEntryInPane(2),
        },
        "tree-view:open-selected-entry-in-pane-4": {
          description: "Open the selected file in the fourth pane.",
          didDispatch: () => this.openSelectedEntryInPane(3),
        },
        "tree-view:open-selected-entry-in-pane-5": {
          description: "Open the selected file in the fifth pane.",
          didDispatch: () => this.openSelectedEntryInPane(4),
        },
        "tree-view:open-selected-entry-in-pane-6": {
          description: "Open the selected file in the sixth pane.",
          didDispatch: () => this.openSelectedEntryInPane(5),
        },
        "tree-view:open-selected-entry-in-pane-7": {
          description: "Open the selected file in the seventh pane.",
          didDispatch: () => this.openSelectedEntryInPane(6),
        },
        "tree-view:open-selected-entry-in-pane-8": {
          description: "Open the selected file in the eighth pane.",
          didDispatch: () => this.openSelectedEntryInPane(7),
        },
        "tree-view:open-selected-entry-in-pane-9": {
          description: "Open the selected file in the ninth pane.",
          didDispatch: () => this.openSelectedEntryInPane(8),
        },
      }),
    });
    this.disposables.add(commandDisposable);

    const activeFileChanged = () => {
      this.pendingAutoReveal = null;
      if (this.dragLayout) return;
      // Don't steal selection from special root sections.
      if (this.hasFocus() && this.getSelectedEntries().some((entry) => entry.special)) return;
      this.selectActiveFile();
      if (lumine.config.get("tree-view.autoReveal")) {
        if (this.dockVisible) this.autoRevealActiveFile();
        else {
          // Keep the public selection current, but opening directories and
          // starting their watchers can wait for an actual viewport.
          this.pendingAutoReveal = {
            path: this.getActivePath(),
            generation: this.selectionGeneration,
          };
        }
      }
    };

    // Update the tree view…
    const updateProjectRoots = () => {
      if (this.projectRootsUpdateQueued) return;
      this.projectRootsUpdateQueued = true;
      queueMicrotask(() => {
        if (this.projectRootsUpdateQueued) this.updateRoots({}, null, true);
      });
    };
    const updateRepositories = debounce(() => this.repositoriesChanged(), 50);
    this.disposables.add(
      // …when the active pane changes.
      lumine.workspace.getCenter().onDidChangeActivePaneItem(activeFileChanged),
      lumine.workspace.observeDockItemVisibility(this, (visible) => this.setDockVisible(visible)),
      lumine.workspace.onDidChangePaneItemURI?.(({ item, oldURI, newURI }) => {
        if (item !== lumine.workspace.getCenter().getActivePaneItem()) return;
        // A move retargets the open document independently of the listings.
        // Following its URI now can select a parent or undo a newer click.
        for (const moves of this.retargetingMoves) {
          if (
            moves.some(
              ({ oldPath, newPath, isDirectory }) =>
                (oldPath === oldURI && newPath === newURI) ||
                (isDirectory &&
                  oldURI &&
                  this.operationPathContains(oldPath, oldURI) &&
                  path.join(newPath, path.relative(oldPath, oldURI)) === newURI),
            )
          )
            return;
        }
        activeFileChanged();
      }) ?? new Disposable(),
      // …when we detect new/deleted files in the project.
      // Coalesce same-turn mutations before the next paint. A timer here can
      // leave the no-project screen visible when startup reveals the dock.
      lumine.project.onDidChangePaths(updateProjectRoots),
      // …when a git repository is added (e.g. git init) or destroyed (e.g. .git
      // deleted), so items subscribe to the new repo or lose their git colors.
      lumine.repositories.onDidChange(updateRepositories),
      repositoryStatusObserver.onDidChangeIgnoredPaths((_repository, changedModels) => {
        if (lumine.config.get("tree-view.hideVcsIgnoredFiles"))
          this.scheduleVisibilityRefresh(false, changedModels);
      }),
      new Disposable(() => {
        this.projectRootsUpdateQueued = false;
        updateRepositories.cancel();
      }),
      // …when the user changes any of the settings that affect what gets shown
      // (and in what order).
      lumine.config.onDidChange("tree-view.hideVcsIgnoredFiles", () => this.refreshVisibility()),
      lumine.config.onDidChange("tree-view.hideIgnoredNames", () => this.refreshVisibility()),
      lumine.config.onDidChange("core.ignoredNames", () =>
        this.refreshVisibility({ ignoredNamesChanged: true }),
      ),
      ...SORTING_CONFIG_KEYS.map((key) =>
        lumine.config.onDidChange(key, () => this.refreshVisibility()),
      ),
      lumine.config.onDidChange("tree-view.squashDirectoryNames", () => this.updateRoots()),
    );
  }

  toggle() {
    return lumine.workspace.toggleDockItem(this);
  }

  // `location` forces which dock the tree opens in; without it the workspace
  // decides, which keeps wherever the user last dragged the tree to.
  async show(focus = false, location = null) {
    const item = lumine.workspace.showDockItem(this, { focus, location: location ?? undefined });
    if (item === this) this.scheduleStickyHeadersUpdate();
    return item;
  }

  hide() {
    return lumine.workspace.hide(this);
  }

  // `getDefaultLocation` is only consulted when the item is opened, so changing
  // the side of an already-open tree means taking it out of the dock it is in
  // and opening it again. Passing `moved` keeps the item alive through the
  // removal; without it the workspace treats the tree as closed and offers it
  // back through `reopenItem`. The location is passed explicitly because a
  // dragged item has its dock remembered, and that memory would otherwise win
  // over the setting the user just changed.
  async moveToPreferredLocation() {
    const location = this.getDefaultLocation();
    const pane = lumine.workspace.paneForItem(this);
    if (!pane) return;
    if (lumine.workspace.paneContainerForItem(this).getLocation() === location) return;
    const hadFocus = this.hasFocus();
    pane.removeItem(this, true);
    await this.show(hadFocus, location);
  }

  focus() {
    return this.element.focus();
  }

  unfocus() {
    return lumine.workspace.getCenter().activate();
  }

  hasFocus() {
    return this.element.ownerDocument.activeElement === this.element;
  }

  toggleFocus() {
    if (this.hasFocus()) {
      return this.unfocus();
    } else {
      return this.show(true);
    }
  }

  // Special roots

  addSpecialRoot(config, expansionStates) {
    const section = new TreeRootSection(this, config, expansionStates);
    this.specialRoots.push(section);
    this.rebuildVisibleRows();
    return section;
  }

  removeSpecialRoot(section) {
    const index = this.specialRoots.indexOf(section);
    if (index === -1) return;
    section.destroy();
    this.specialRoots.splice(index, 1);
    this.rebuildVisibleRows();
  }

  // A closed section keeps its entries registered so it can reopen without
  // reading the disk again, so nothing drops them out of the selection the way
  // `collapseTreeEntry` does for a directory it unregisters. Hand the selection
  // to a row that stays on screen rather than leaving it on one nobody can see.
  releaseSelectionInSection(section) {
    const stays = section.isRenderable();
    let released = false;
    for (const entry of this.selectedEntries) {
      if (entry.section !== section || (stays && entry === section.root)) continue;
      this.selectedEntries.delete(entry);
      released = true;
      entry.syncViews();
      if (this.lastFocusedEntry === entry) this.lastFocusedEntry = null;
    }
    if (!released) return;

    if (this.selectedEntries.size > 0) {
      this.scheduleStickyHeadersUpdate();
      return;
    }
    this.selectEntry(stays ? section.root : this.roots[0]);
  }

  refreshSpecialRoots() {
    for (const section of this.specialRoots) {
      section.refreshEntries();
    }
    this.rebuildVisibleRows();
  }

  entryClicked(event) {
    let entry = this.treeEntryForElement(event.target);
    if (!entry) return;

    const action = openingActionForMouseEvent(event, entry);
    if (action) {
      event.preventDefault();
      event.stopPropagation();
      this.selectEntryForOpening(entry, action);
      return this.openFromClick(entry, action);
    }

    let { detail = 1 } = event;
    let isRecursive = event.altKey ?? false;

    if (entry.kind === "directory") {
      let doubleClick = lumine.config.get("tree-view.dirDoubleClick");
      if (doubleClick) {
        const disclosureClicked = event.target.closest?.(".tree-view-disclosure") != null;
        if (disclosureClicked) {
          if (detail === 1) {
            this.selectEntry(entry);
            entry.toggleExpansion(isRecursive);
          }
          return;
        }
        // Double-click mode
        if (detail === 1) {
          this.selectEntry(entry);
        } else if (detail === 2) {
          entry.toggleExpansion(isRecursive);
        }
      } else {
        // Single-click mode: every click selects and toggles
        this.selectEntry(entry);
        entry.toggleExpansion(isRecursive);
      }
    } else if (entry.kind === "file") {
      let doubleClick = lumine.config.get("tree-view.fileDoubleClick");
      if (doubleClick) {
        // Double-click mode
        if (detail === 1) {
          this.selectEntry(entry);
        } else if (detail === 2) {
          return this.openAfterPromise(
            entry.getPath(),
            { searchAllPanes: lumine.config.get("core.reuseOpenFilesAcrossPanes") },
            event,
          );
        }
      } else {
        // Single-click mode: every click selects and opens
        this.selectEntry(entry);
        return this.fileViewEntryClicked(event);
      }
    }
  }

  selectEntryForOpening(entry, action) {
    this.selectOnMouseUp = null;
    if (action === "launcher" || !this.selectedEntries.has(entry)) {
      this.selectEntry(entry);
      this.showFullMenu();
    }
  }

  get launcher() {
    return this.openers?.launcher.current ?? null;
  }

  get openExternal() {
    return this.openers?.external.current ?? null;
  }

  async openFromClick(entry, action) {
    try {
      if (action === "launcher") {
        const launcher = this.launcher;
        if (!launcher) return;
        const { documentPane: pane } = lumine.workspace.resolveCommandContext(this.element);
        await launcher.open({ path: entry.getPath(), pane });
      } else {
        const provider = this.openExternal;
        if (!provider) return;
        const selectedPaths = new Set(this.selectedPaths());
        await Promise.all(Array.from(selectedPaths, (entryPath) => provider[action](entryPath)));
      }
    } catch (error) {
      if (!this.destroyed) {
        lumine.notifications.addWarning("Unable to run the selected opening action.", {
          detail: error?.message ?? String(error),
          persistent: true,
        });
      }
    }
  }

  fileViewEntryClicked(event) {
    if (this.destroyed || this.activationSignal?.aborted) return;
    const filePath = this.treeEntryForElement(event.target)?.getPath();
    if (!filePath) return;
    const { detail = 1 } = event;
    const searchAllPanes = lumine.config.get("core.reuseOpenFilesAcrossPanes");
    if (detail >= 2) {
      return this.openAfterPromise(filePath, { searchAllPanes }, event);
    }
    const workspace = lumine.workspace;
    const { documentPane } = event.context ?? workspace.resolveCommandContext(event);
    const activation = workspace.capturePaneActivation(documentPane, {
      acceptsItem: (item) => matchesOpenItem(workspace, filePath, item),
    });
    this.disposables.add(activation);
    const openPromise = workspace.open(filePath, {
      pending: lumine.config.get("core.allowPendingPaneItems"),
      activatePane: false,
      searchAllPanes,
      activation,
    });
    this.currentlyOpening.set(filePath, openPromise);
    const forgetOpening = () => {
      if (this.currentlyOpening.get(filePath) === openPromise)
        this.currentlyOpening.delete(filePath);
    };
    // A canceled preview can remain in its opener while a new gesture begins.
    if (activation.signal.aborted) forgetOpening();
    else activation.signal.addEventListener("abort", forgetOpening, { once: true });
    return openPromise.finally(() => {
      activation.signal.removeEventListener("abort", forgetOpening);
      this.disposables.remove(activation);
      activation.dispose();
      forgetOpening();
    });
  }

  async openAfterPromise(uri, options, event) {
    if (this.destroyed || this.activationSignal?.aborted) return;
    const workspace = lumine.workspace;
    const opening = this.currentlyOpening.get(uri);
    const { window, documentPane: pane } =
      event?.context ?? workspace.resolveCommandContext(event ?? this.element);
    if (!window || !pane) return;
    const container = pane.getContainer();
    if (container?.getWindow() !== window) return;
    const matches = (item) => matchesOpenItem(workspace, uri, item);
    const activation = workspace.capturePaneActivation(pane, { acceptsItem: matches });
    this.disposables.add(activation);
    try {
      if (!opening) return await workspace.open(uri, { ...options, activation });

      const item = await opening;
      if (
        this.destroyed ||
        lumine.workspace !== workspace ||
        window.isDestroyed() ||
        pane.isDestroyed() ||
        pane.getContainer() !== container ||
        container.getWindow() !== window
      )
        return;

      const openedPane = workspace.paneForItem(item);
      if (!openedPane || openedPane.isDestroyed() || !matches(item)) return;
      if (!activation.isCurrent()) {
        // The completed preview can be pinned in place without selecting its tab.
        if (!options.pending && openedPane.getPendingItem() === item) openedPane.clearPendingItem();
        return item;
      }
      return await workspace.open(item, { ...options, pane: openedPane, activation });
    } finally {
      this.disposables.remove(activation);
      activation.dispose();
    }
  }

  // A repository arriving or leaving changes what the loaded entries report,
  // never the tree itself. The shared observer re-routes those models in bounded
  // event-loop slices; rebuilding roots here used to discard the scroll offset.
  repositoriesChanged() {
    if (this.destroyed || lumine.isDestroying || !lumine.project) return;
    repositoryStatusObserver.repositoriesChanged();
  }

  // Update the state of the tree view by synchronizing it with the state of
  // the filesystem and the user's current settings.
  updateRoots(expansionStates = {}, selectionState = null, pathsChanged = false) {
    // Repository destruction can schedule this callback while the window is
    // shutting down, after Environment has already cleared its project.
    if (this.destroyed || lumine.isDestroying || !lumine.project) return;

    // An explicit restore also consumes any queued project-path refresh.
    this.projectRootsUpdateQueued = false;
    if (this.dragLayout) return this.dragLayout.deferRoots(expansionStates, selectionState);
    const projectPaths = (lumine.project.getPaths() ?? []).filter((projectPath) =>
      path.isAbsolute(projectPath),
    );
    // Adding or reordering projects does not invalidate existing listings,
    // watchers or mounted rows. Explicit restores and configuration changes
    // still require fresh models. Keep the full restore for a selection that
    // must migrate from a removed root to another overlapping project.
    const retained = new Map();
    if (pathsChanged && this.rootsLoadingView.hidden) {
      const paths = new Set(projectPaths);
      for (const root of this.roots) {
        if (paths.has(root.getPath())) retained.set(root.getPath(), root);
      }
      if (retained.size && retained.size !== this.roots.length) {
        for (let entry of this.selectedEntries) {
          if (entry.section) continue;
          while (entry.parent) entry = entry.parent;
          if (!retained.has(entry.getPath())) {
            retained.clear();
            break;
          }
        }
      }
    }
    const selectedEntries = retained.size ? [] : this.getSelectedEntries();
    const isProjectEntry = (entry) => !entry.section && this.treeEntries.has(entry);
    const selectedProjectEntries = selectedEntries.filter(isProjectEntry);
    const retainedSelection = new Set(selectedEntries.filter((entry) => !isProjectEntry(entry)));
    const selectedPaths =
      selectionState?.selectedPaths ?? selectedProjectEntries.map((entry) => entry.getPath());
    const focusedEntry = retained.size ? null : this.selectedEntry();
    const focusedPath =
      selectionState?.focusedPath ??
      (focusedEntry && isProjectEntry(focusedEntry) ? focusedEntry.getPath() : null);
    const updateGeneration = ++this.rootsUpdateGeneration;
    this.pendingRevealBranch = null;
    this.setRootsLoading(projectPaths.length > 0 && !retained.size);
    this.collectingRoots = false;
    this.rootRowsPending = false;
    let oldExpansionStates = {};
    for (let root of this.roots) {
      if (retained.has(root.getPath())) continue;
      if (!retained.size)
        oldExpansionStates[root.directory.path] = root.directory.serializeExpansionState();
      root.directory.destroy();
      this.unregisterTreeEntry(root);
    }
    this.roots = [];
    if (projectPaths.length > 0) {
      this.viewport.hidden = false;
      let addProjectsViewElement = this.element.querySelector("#add-projects-view");
      if (addProjectsViewElement) {
        this.focusOutFrame.cancel();
        this.addProjectsView?.destroy();
        this.element.removeChild(addProjectsViewElement);
        this.addProjectsView = null;
      }
      if (IgnoredNames == null) {
        IgnoredNames = require("./entries/ignored-names");
      }

      for (let projectPath of projectPaths) {
        const existing = retained.get(projectPath);
        if (existing) {
          this.roots.push(existing);
          continue;
        }
        let directory = new Directory({
          name: path.basename(projectPath),
          fullPath: projectPath,
          symlink: false,
          isRoot: true,
          expansionState: expansionStates[projectPath] ??
            oldExpansionStates[projectPath] ?? { isExpanded: true },
          ignoredNames: new IgnoredNames(projectPath),
          useSyncFS: this.useSyncFS,
        });

        let root = this.createDirectoryTreeEntry(directory, null, { projectRoot: true });
        this.roots.push(root);
      }
      this.rebuildVisibleRows({ preserveScroll: retained.size > 0 });
      const expandedRoots = this.roots.filter((root) => root.directory.expansionState.isExpanded);
      this.collectingRoots = expandedRoots.length > 1;
      // Root expansions are queued by createDirectoryTreeEntry. Wait for the
      // branch publication, which completes before its watcher is ready.
      const listings = Promise.resolve().then(async () => {
        await Promise.allSettled(expandedRoots.map((root) => root.entriesLoadedPromise));
        if (this.destroyed || updateGeneration !== this.rootsUpdateGeneration) return;
        this.collectingRoots = false;
        this.publishRootRows();
      });
      const selection = this.validateProjectRoots(updateGeneration).then(() =>
        this.restoreProjectSelection(
          selectedPaths,
          focusedPath,
          retainedSelection,
          updateGeneration,
        ),
      );
      return Promise.all([selection, listings])
        .then(([restoredSelection]) => restoredSelection)
        .finally(() => {
          if (!this.destroyed && updateGeneration === this.rootsUpdateGeneration) {
            this.setRootsLoading(false);
            if (!this.roots.length) this.showAddProjects();
          }
        });
    } else {
      this.rebuildVisibleRows({ preserveScroll: false });
      return this.showAddProjects();
    }
  }

  publishRootRows() {
    if (!this.rootRowsPending && !this.expansionFrame?.pending) return;
    this.rootRowsPending = false;
    this.refreshVisibility({ fromListing: true });
  }

  showAddProjects() {
    this.viewport.hidden = !this.specialRoots.some((section) => section.isRenderable());
    this.lastFocusedEntry = null;
    if (this.addProjectsView) return;
    const AddProjectsView = require("./dialogs/add-projects-view");
    this.addProjectsView = new AddProjectsView();
    if (this.projectList) this.addProjectsView.setProjectList(this.projectList);
    if (this.recentList) this.addProjectsView.setRecentList(this.recentList);
    return this.element.appendChild(this.addProjectsView.element);
  }

  setRootsLoading(loading) {
    if (this.rootsLoadingView.hidden === !loading) return;
    if (loading && this.viewport.isConnected && this.roots.length) {
      // Keep the last complete frame under the delayed dock status. Clone
      // only mounted rows, without live entry bindings, scrollbar observers
      // or the offscreen width probe containing every filename.
      const previous = document.createElement("div");
      previous.className = "tree-view-previous";
      previous.inert = true;
      previous.setAttribute("aria-hidden", "true");
      const rows = this.list.cloneNode(false);
      for (const child of this.list.children) {
        if (child !== this.rowWindow?.widths && child !== this.pendingRowWindow?.widths)
          rows.appendChild(child.cloneNode(true));
      }
      rows.style.left = `${-this.scrollPosition.left}px`;
      rows.style.top = `${-this.scrollPosition.top}px`;
      if (this.contentWidth > 0) rows.style.width = `${this.contentWidth}px`;
      previous.append(rows, this.stickyHeaderLayer.cloneNode(true));
      this.viewport.appendChild(previous);
      this.previousRows = previous;
    } else if (!loading) {
      this.previousRows?.remove();
      this.previousRows = null;
    }
    this.element.classList.toggle("tree-view-loading", loading);
    this.rootsLoadingView.hidden = !loading;
  }

  async validateProjectRoots(generation) {
    const roots = this.roots;
    const present = await Promise.all(
      roots.map((root) =>
        fs.promises.stat(root.getPath()).then(
          (stat) => {
            root.directory.stats = stat;
            return stat.isDirectory();
          },
          () => false,
        ),
      ),
    );
    if (this.destroyed || generation !== this.rootsUpdateGeneration || present.every(Boolean))
      return;

    const selected = this.selectedEntry();
    this.roots = roots.filter((_root, index) => present[index]);
    for (const root of roots.filter((_root, index) => !present[index])) {
      root.directory.destroy();
      this.unregisterTreeEntry(root);
    }
    this.rebuildVisibleRows();
    if (selected && !this.treeEntries.has(selected) && !this.selectedEntries.size) {
      this.selectEntry(this.roots[0]);
    }
  }

  async restoreProjectSelection(selectedPaths, focusedPath, retainedSelection, updateGeneration) {
    if (selectedPaths.length === 0 || updateGeneration !== this.rootsUpdateGeneration) return [];

    const uniqueEntries = new Set();
    const restoredEntriesByPath = new Map();
    for (const selectedPath of selectedPaths) {
      const entry = await this.entryForPathAfterExpansion(selectedPath, updateGeneration);
      if (updateGeneration !== this.rootsUpdateGeneration) return [];
      if (!entry) continue;
      restoredEntriesByPath.set(selectedPath, entry);
      uniqueEntries.add(entry);
    }

    if (updateGeneration !== this.rootsUpdateGeneration) return [];

    // A click made while the filesystem was being read is newer than the
    // selection captured before the rebuild, so it must win.
    if (
      this.selectedEntries.size !== retainedSelection.size ||
      Array.from(retainedSelection).some((entry) => !this.selectedEntries.has(entry))
    ) {
      return [];
    }

    const restoredEntries = [...uniqueEntries];
    for (const entry of restoredEntries) {
      this.selectedEntries.add(entry);
      entry.syncViews();
    }

    const restoredFocus = restoredEntriesByPath.get(focusedPath);
    if (restoredFocus) {
      this.lastFocusedEntry = restoredFocus;
    } else if (!this.lastFocusedEntry || !this.selectedEntries.has(this.lastFocusedEntry)) {
      this.lastFocusedEntry = restoredEntries.at(-1) ?? null;
    }
    this.scheduleStickyHeadersUpdate();
    return restoredEntries;
  }

  async entryForPathAfterExpansion(entryPath, updateGeneration) {
    let entry = this.treeEntryForPath(entryPath);
    while (entry && !entry.isPathEqual(entryPath)) {
      if (updateGeneration !== this.rootsUpdateGeneration || entry.kind !== "directory") {
        return null;
      }

      await entry.expand();
      if (updateGeneration !== this.rootsUpdateGeneration || !this.treeEntries.has(entry)) {
        return null;
      }

      const direct = indexedChild(entry, path.basename(entryPath));
      if (direct?.getPath() === entryPath && !this.isEntryFiltered(direct)) return direct;
      const children = this.visibleChildren(entry);
      // A newly squashed row also represents the previously selected parent.
      const squashed = children.find(
        (child) =>
          child.directory?.squashedNames &&
          (child.directory.sourcePath === entryPath ||
            this.operationPathContains(child.directory.sourcePath, entryPath)) &&
          this.operationPathContains(entryPath, child.getPath()),
      );
      if (squashed) return squashed;
      let nextEntry = children.find((child) => child.isPathEqual(entryPath));
      if (!nextEntry) {
        let bestMatchLength = 0;
        for (const child of children) {
          const childPath = child.getPath();
          if (child.contains(entryPath) && childPath.length > bestMatchLength) {
            nextEntry = child;
            bestMatchLength = childPath.length;
          }
        }
      }

      // If the selected item was removed by the new ignore filter, keep the
      // nearest ancestor that is still visible instead of jumping to a root.
      if (!nextEntry) return entry;
      entry = nextEntry;
    }
    return entry;
  }

  getActivePath() {
    return lumine.workspace.getCenter()?.getActivePaneItem()?.getPath?.();
  }

  selectActiveFile() {
    const entry = this.treeEntryForPath(this.getActivePath());
    return entry ? this.selectEntry(entry) : this.deselect();
  }

  publishRevealBranch(branch) {
    if (!branch || this.pendingRevealBranch !== branch) return;
    this.pendingRevealBranch = null;
    const { entry } = branch;
    if (
      !this.activationSignal?.aborted &&
      entry.isExpanded &&
      !entry.restoringExpansion &&
      this.treeEntries.has(entry)
    ) {
      this.refreshVisibility();
    }
  }

  async revealPath(filePath, options = {}) {
    if (this.destroyed || this.activationSignal?.aborted) return "cancelled";
    const revealGeneration = ++this.revealGeneration;
    let selectionGeneration = this.selectionGeneration;
    // Apply project changes already queued when the caller requested the reveal.
    if (this.projectRootsUpdateQueued) await Promise.resolve();
    const rootsGeneration = this.rootsUpdateGeneration;
    const isCurrent = () =>
      !this.destroyed &&
      !this.activationSignal?.aborted &&
      revealGeneration === this.revealGeneration &&
      rootsGeneration === this.rootsUpdateGeneration &&
      selectionGeneration === this.selectionGeneration;

    try {
      if (!isCurrent()) return "cancelled";
      this.publishRevealBranch(this.pendingRevealBranch);
      if (!isCurrent()) return "cancelled";
      if (typeof filePath !== "string" || !path.isAbsolute(filePath)) return "not-found";
      const [rootPath, relativePath] = lumine.project.relativizePath(path.resolve(filePath));
      if (rootPath == null) return "not-found";

      const {
        show,
        focus = lumine.config.get("tree-view.focusOnReveal"),
        center = true,
        expandTarget = true,
        navigation = false,
      } = options;
      const shown = await (show || focus ? this.show(focus) : this);
      if (shown !== this || !isCurrent()) return "cancelled";

      const caseInsensitive = fs.isCaseInsensitive();
      const pathKey = (value) => (caseInsensitive ? value.toLowerCase() : value);
      const target = pathKey(path.join(rootPath, relativePath));
      const components = relativePath.split(path.sep);
      let entry = this.roots.find((root) => root.getPath() === rootPath);
      const expansions = [];
      let result = "not-found";
      let revealedEntry;
      let branch;
      try {
        while (entry) {
          if (this.isChildFiltered(entry)) {
            result = "excluded";
            break;
          }
          const entryPath = pathKey(entry.getPath());
          const isTarget =
            target === entryPath ||
            (entry.directory?.squashedNames && entryPath.startsWith(target + path.sep));
          if (entry.kind === "directory" && (expandTarget || !isTarget)) {
            // Hold the first branch this reveal opens while its listings load.
            // Other branches remain free to publish their own updates.
            if (!branch && !entry.isExpanded) {
              branch = { entry };
              this.pendingRevealBranch = branch;
            }
            const expansion = entry.expand();
            // Watcher readiness may reject while this request still awaits listings.
            expansion.catch(() => {});
            expansions.push(expansion);
            await (entry.entriesLoadedPromise ?? expansion);
            if (
              !isCurrent() ||
              (branch && this.pendingRevealBranch !== branch) ||
              !entry.isExpanded ||
              entry.directory.destroyed ||
              !this.treeEntries.has(entry)
            ) {
              result = "cancelled";
              break;
            }
            if (this.isEntryFiltered(entry)) {
              result = "excluded";
              break;
            }
          }
          if (isTarget) {
            revealedEntry = entry;
            break;
          }
          if (entry.kind !== "directory") break;

          // A squashed row can consume several components. Find the next one
          // in the unfiltered children and prefer the caller's exact spelling.
          const remaining = path.relative(entryPath, target).split(path.sep);
          if (remaining[0] === "..") break;
          const name = components[components.length - remaining.length];
          const children = entry.children;
          entry = indexedChild(entry, name) ?? children.find((child) => child.item.name === name);
          if (!entry && caseInsensitive) {
            entry = children.find((child) => pathKey(child.item.name) === remaining[0]);
          }
        }
      } finally {
        this.publishRevealBranch(branch);
      }

      if (isCurrent() && revealedEntry) {
        // A reveal can finish before the other projects have loaded.
        this.publishRootRows();
        if (this.isEntryFiltered(revealedEntry)) {
          result = "excluded";
        } else if (this.visibleRows[revealedEntry.index] === revealedEntry) {
          selectionGeneration = (selectionGeneration || 0) + 1;
          this.selectEntry(revealedEntry);
          // Selection listeners can start a new reveal or tear down this tree.
          if (isCurrent() && this.selectedEntries.has(revealedEntry)) {
            this.scrollToEntry(revealedEntry, center);
            if (navigation) lumine.scrollbars.reveal(this.scroller);
            result = "revealed";
          } else {
            result = "cancelled";
          }
        } else {
          result = "cancelled";
        }
      }
      await Promise.all(expansions);
      if (!isCurrent()) return "cancelled";
      if (
        result === "revealed" &&
        (revealedEntry.directory?.destroyed ||
          this.visibleRows[revealedEntry.index] !== revealedEntry)
      ) {
        return "cancelled";
      }
      return result;
    } catch (error) {
      if (!isCurrent()) return "cancelled";
      throw error;
    }
  }

  revealActiveFile(options = {}) {
    return this.revealPath(this.getActivePath(), options);
  }

  resumeAutoReveal() {
    if (!this.pendingAutoReveal || !this.dockVisible || !this.scrollportHeight) return;
    const { path, generation } = this.pendingAutoReveal;
    this.pendingAutoReveal = null;
    if (
      this.destroyed ||
      this.dragLayout ||
      generation !== this.selectionGeneration ||
      path !== this.getActivePath() ||
      !lumine.config.get("tree-view.autoReveal")
    )
      return;
    this.autoRevealActiveFile();
  }

  autoRevealActiveFile() {
    Promise.resolve(this.revealActiveFile({ show: false, focus: false, center: false })).catch(
      (error) => console.warn("Unable to reveal the active file in Tree View", error),
    );
  }

  // Creating an entry completes before its watcher necessarily reports the
  // changed directory. Refresh the closest loaded directory first, then reveal
  // the entry because the create dialog deliberately leaves the user in the
  // tree. Copy, move and paste operations must not use this: they do not open
  // ancestors, select the destination or scroll it into view.
  async revealCreatedPath(entryPath) {
    try {
      if (lumine.config.get("tree-view.squashDirectoryNames")) {
        const generation = this.selectionGeneration;
        await this.updateRoots();
        if (this.destroyed || generation !== this.selectionGeneration) return;
      } else {
        this.treeEntryForPath(entryPath)?.reload();
      }
      await this.revealPath(entryPath, { show: true, expandTarget: false });
    } catch (error) {
      // The filesystem operation has already succeeded. A watcher race or a
      // closing dock must not turn it into a reported copy/move failure merely
      // because its visual follow-up could not finish.
      console.warn(`tree-view: could not reveal ${entryPath}: ${error.message}`);
    }
  }

  // Copies every selected path, one per line, in the order the rows appear on
  // screen.
  //
  // Two kinds of row contribute nothing and are skipped rather than copied as
  // a blank line: a section header stands for a path rather than owning one,
  // and a project folder relativizes to nothing. When that leaves nothing at
  // all the clipboard is left as it was rather than emptied. A path can be on
  // screen twice — a pinned row and its project copy — and is copied once.
  copySelectedEntryPath(relativePath = false) {
    const paths = new Set();
    for (const entry of this.getSelectedEntries()) {
      if (entry.specialRoot) continue;
      let pathToCopy = entry.getPath();
      if (pathToCopy && relativePath) {
        pathToCopy = lumine.project.relativize(pathToCopy);
      }
      if (pathToCopy) paths.add(pathToCopy);
    }
    if (paths.size === 0) return;
    return lumine.clipboard.write(Array.from(paths).join("\n"));
  }

  entryForPath(entryPath) {
    if (this.treeEntries) {
      return this.elementForTreeEntry(this.treeEntryForPath(entryPath)) ?? undefined;
    }

    let entries = Array.from(this.list.querySelectorAll(".entry"));
    // A symlink entry also matches its target's path via realpath, so an exact
    // path match anywhere in the list must beat an earlier realpath alias.
    let realPathMatchEntry = null;
    let bestMatchEntry = null,
      bestMatchLength = 0;
    for (let entry of entries) {
      let currentPath = entry.getPath();
      if (currentPath === entryPath) return entry;
      if (realPathMatchEntry == null && entry.isPathEqual(entryPath)) {
        realPathMatchEntry = entry;
      }
      if (entry.directory?.contains(entryPath) && currentPath.length > bestMatchLength) {
        bestMatchEntry = entry;
        bestMatchLength = currentPath.length;
      }
    }
    return realPathMatchEntry ?? bestMatchEntry;
  }

  selectEntryForPath(entryPath) {
    let entry = this.treeEntryForPath(entryPath);
    return this.selectEntry(entry);
  }

  moveDown(event) {
    event?.stopImmediatePropagation();
    // While the last complete frame is on screen, the new root headers
    // underneath it are still being validated and cannot take selection.
    if (this.previousRows) return;
    lumine.scrollbars.reveal(this.scroller);
    if (this.roots.length === 0 && !this.selectedEntry()) {
      return this.moveEmptyViewSelection(1);
    }
    // Not `selectedEntry()`: after a shift-arrow range that is the anchor, and
    // an arrow key carries on from the end the range grew to.
    const selectedEntry = this.keyboardEntry();
    if (selectedEntry != null) {
      const nextEntry = this.visibleRows[selectedEntry.index + 1];
      if (nextEntry) this.selectEntry(nextEntry);
    } else {
      this.selectEntry(this.roots[0]);
    }
    return this.scrollToEntry(this.selectedEntry(), false);
  }

  moveUp(event) {
    event?.stopImmediatePropagation();
    if (this.previousRows) return;
    lumine.scrollbars.reveal(this.scroller);
    if (this.roots.length === 0 && !this.selectedEntry()) {
      return this.moveEmptyViewSelection(-1);
    }
    let selectedEntry = this.keyboardEntry();
    if (selectedEntry != null) {
      let previousEntry = this.previousEntry(selectedEntry);
      if (previousEntry) {
        this.selectEntry(previousEntry);
      } else {
        this.selectEntry(selectedEntry.parent);
      }
    } else {
      this.selectEntry(this.visibleRows[this.visibleRows.length - 1]);
    }
    return this.scrollToEntry(this.selectedEntry(), false);
  }

  // The index of the row a keyboard move continues from: the end of the
  // selection furthest from `lastFocusedEntry`, which is the row the last
  // plain move or click landed on and the row shift-click sweeps from.
  //
  // With one row selected the two are the same row. They differ only after a
  // shift-arrow range, where the far end is the one that moved — and where the
  // next keystroke, plain or shifted, has to carry on from.
  //
  // Returns -1 when nothing is selected.
  keyboardIndex() {
    if (!this.selectedEntries.size) return -1;
    const rows = this.visibleRows;
    const anchor = this.lastFocusedEntry ?? this.selectedEntry();
    if (!anchor || rows[anchor.index] !== anchor) return -1;
    const anchorIndex = anchor.index;

    let first = anchorIndex;
    let last = anchorIndex;
    for (const entry of this.selectedEntries) {
      const index = entry.index;
      if (rows[index] !== entry) continue;
      if (index < first) first = index;
      if (index > last) last = index;
    }
    return anchorIndex - first >= last - anchorIndex ? first : last;
  }

  keyboardEntry() {
    return this.visibleRows[this.keyboardIndex()] ?? null;
  }

  // Grows or shrinks the selection by one visible row. This is Shift+ArrowUp
  // and Shift+ArrowDown.
  //
  // The range grows from `lastFocusedEntry` and the far end moves, so
  // reversing direction shrinks the range back towards that row instead of
  // starting a new one.
  extendSelection(delta, event) {
    event?.stopImmediatePropagation();
    if (this.previousRows) return;
    lumine.scrollbars.reveal(this.scroller);
    const rows = this.visibleRows;
    const anchorIndex = (this.lastFocusedEntry ?? this.selectedEntry())?.index ?? -1;
    const movingIndex = this.keyboardIndex();
    if (anchorIndex === -1 || movingIndex === -1) {
      return delta > 0 ? this.moveDown() : this.moveUp();
    }

    // Already against the top or the bottom of the tree: keep the range as it
    // is rather than collapsing it back to the anchor.
    const target = rows[movingIndex + delta];
    if (!target) return;

    this.selectRange(rows[anchorIndex], target);
    this.showMultiSelectMenuIfNecessary();
    this.scrollToEntry(target, false);
    return target;
  }

  previousEntry(entry) {
    return entry?.index > 0 && this.visibleRows[entry.index] === entry
      ? this.visibleRows[entry.index - 1]
      : null;
  }

  emptyViewControls() {
    return this.addProjectsView?.getNavigableElements() ?? [];
  }

  selectedEmptyViewControl() {
    let selected = this.addProjectsView?.element.querySelector(".btn.selected");
    if (this.emptyViewControls().includes(selected)) return selected;
    return null;
  }

  selectEmptyViewControl(control) {
    if (!control) return;
    this.deselect();
    this.addProjectsView?.clearSelection();
    this.lastFocusedEntry = null;
    control.classList.add("selected");
    this.scrollToEmptyViewControl(control);
    return control;
  }

  moveEmptyViewSelection(delta) {
    let controls = this.emptyViewControls();
    if (controls.length === 0) return;

    let selected = this.selectedEmptyViewControl();
    let index = controls.indexOf(selected);
    if (index === -1) {
      index = delta < 0 ? controls.length : -1;
    }
    return this.selectEmptyViewControl(
      controls[(index + delta + controls.length) % controls.length],
    );
  }

  activateSelectedEmptyViewControl() {
    let control =
      this.selectedEmptyViewControl() ?? this.selectEmptyViewControl(this.emptyViewControls()[0]);
    return control?.click();
  }

  scrollToEmptyViewControl(control) {
    const scrollLeft = this.scrollPosition.left;
    if (control.scrollIntoViewIfNeeded) {
      control.scrollIntoViewIfNeeded(false);
    } else {
      control.scrollIntoView({ block: "nearest" });
    }
    this.setScrollLeft(scrollLeft);
  }

  expandDirectory(isRecursive = false) {
    if (this.previousRows) return;
    const directory = this.selectedEntry();
    lumine.scrollbars.reveal(this.scroller);
    if (directory?.kind !== "directory") return;
    if (isRecursive === false && directory.isExpanded) {
      if (this.visibleRows[directory.index + 1]?.parent === directory) {
        // The next projected row is the first child of the expanded folder.
        return this.moveDown();
      }
    } else {
      return directory.expand(isRecursive);
    }
  }

  collapseDirectory(isRecursive = false, allDirectories = false) {
    if (this.previousRows) return;
    lumine.scrollbars.reveal(this.scroller);
    if (allDirectories) {
      let changed = false;
      for (const root of this.roots) {
        if (!this.collapseBranch(root, true)) continue;
        changed = true;
        if (!this.selectedEntries.size) this.selectEntry(root);
      }
      if (changed) this.rebuildVisibleRows();
      return;
    }
    let selectedEntry = this.selectedEntry();
    if (!selectedEntry) return;

    let directory = selectedEntry.kind === "directory" ? selectedEntry : selectedEntry.parent;
    while (directory && !directory.isExpanded) directory = directory.parent;
    if (directory) {
      directory.collapse(isRecursive);
      return this.selectEntry(directory);
    }
  }

  openSelectedEntry(options = {}, expandDirectory = false, event) {
    if (this.previousRows) return;
    let selectedEntry = this.selectedEntry();
    if (!selectedEntry) {
      if (!expandDirectory) return this.activateSelectedEmptyViewControl();
      return;
    }

    if (selectedEntry.kind === "directory") {
      if (expandDirectory) {
        return this.expandDirectory(false);
      } else {
        return selectedEntry.toggleExpansion();
      }
    } else if (selectedEntry.kind === "file") {
      if (lumine.config.get("core.reuseOpenFilesAcrossPanes")) {
        options = { searchAllPanes: true, ...options };
      }
      return this.openAfterPromise(selectedEntry.getPath(), options, event);
    }
  }

  openSelectedEntrySplit(orientation, side) {
    if (this.previousRows) return;
    let selectedEntry = this.selectedEntry();
    if (!selectedEntry) return;

    let pane = lumine.workspace.getCenter().getActivePane();
    if (!pane || selectedEntry.kind !== "file") return;

    if (lumine.workspace.getCenter().getActivePaneItem()) {
      let split = pane.split(orientation, side);
      return lumine.workspace.openURIInPane(selectedEntry.getPath(), split);
    } else {
      return this.openSelectedEntry({}, true);
    }
  }

  openSelectedEntryRight() {
    return this.openSelectedEntrySplit("horizontal", "after");
  }

  openSelectedEntryLeft() {
    return this.openSelectedEntrySplit("horizontal", "before");
  }

  openSelectedEntryUp() {
    return this.openSelectedEntrySplit("vertical", "before");
  }

  openSelectedEntryDown() {
    return this.openSelectedEntrySplit("vertical", "after");
  }

  openSelectedEntryInPane(index) {
    if (this.previousRows) return;
    let selectedEntry = this.selectedEntry();
    if (selectedEntry == null) return;

    let pane = lumine.workspace.getCenter().getPanes()[index];
    if (pane && selectedEntry.kind === "file") {
      return lumine.workspace.open(selectedEntry.getPath(), { pane });
    }
  }

  fileOperationContext(event) {
    if (!event?.target) return { fromTree: this.hasFocus(), path: this.getActivePath() };
    const fromTree = this.element.contains(event.target);
    if (fromTree) return { fromTree: true };
    const context = event.context ?? lumine.workspace.resolveCommandContext(event);
    const item = event.target.closest?.(".tab")?.item ?? context.documentItem;
    return { fromTree: false, path: item?.getPath?.() };
  }

  moveSelectedEntry(event) {
    const context = this.fileOperationContext(event);
    let oldPath;
    if (context.fromTree) {
      let entry = this.selectedEntry();
      // Can't move it if it's a root project directory.
      if (!entry || this.roots.includes(entry)) {
        return;
      }
      oldPath = entry.getPath();
    } else {
      oldPath = context.path;
    }
    if (!oldPath) return;
    let operationResult;
    const MoveDialog = require("./dialogs/move-dialog");
    let dialog = new MoveDialog(oldPath, {
      move: async (initialPath, newPath) => {
        try {
          operationResult = await this.runFileMove(initialPath, newPath);
          return operationResult;
        } catch (error) {
          operationResult = error;
          throw error;
        }
      },
      willMove: async ({ initialPath, newPath, updateReferences, signal }) => {
        const isDirectory = this.operationPathSnapshot(initialPath)?.isDirectory ?? false;
        const payload = {
          files: [{ oldPath: initialPath, newPath, isDirectory }],
          updateReferences,
          signal: this.preparationSignal(signal),
        };
        const preparation = await this.fileOperationEvents?.will("willRename", payload);
        if (preparation === false || payload.signal?.aborted) {
          await disposePreparation(preparation);
          return false;
        }
        try {
          if (this.emitter.emit("will-move-entry", { initialPath, newPath }) === false) {
            await disposePreparation(preparation);
            return false;
          }
          return preparation;
        } catch (error) {
          await disposePreparation(preparation);
          throw error;
        }
      },
      onMove: async ({ initialPath, newPath, open }) => {
        this.reportOperationCleanup(operationResult);
        this.emitter.emit("entry-moved", { initialPath, newPath });
        if (this.fileOperationEvents) {
          const isDirectory = this.operationPathSnapshot(newPath)?.isDirectory ?? false;
          await this.fileOperationEvents.did("didRename", {
            files: operationResult?.renames?.length
              ? operationResult.renames
              : [{ oldPath: initialPath, newPath, isDirectory }],
          });
          const entries = operationResult?.creates || [];
          if (entries.length) {
            await this.fileOperationEvents.did("didCreate", {
              paths: entries.map((entry) => entry.path),
              entries,
            });
          }
        }
        // The move transaction has already retargeted open documents.
        if (open) lumine.workspace.open(newPath);
      },
      onMoveFailed: async ({ initialPath, newPath }) => {
        this.reportOperationCleanup(operationResult);
        const renames = operationResult?.renames || [];
        if (renames.length) {
          this.refreshSpecialRoots();
          await this.fileOperationEvents?.did("didRename", { files: renames });
        }
        const entries = operationResult?.creates || [];
        if (entries.length) {
          await this.fileOperationEvents?.did("didCreate", {
            paths: entries.map((entry) => entry.path),
            entries,
          });
        }
        return this.emitter.emit("move-entry-failed", { initialPath, newPath });
      },
    });
    if (!this.observeOperationDialog(dialog)) return;
    dialog.attach();
    // This method used to return nothing. We might as well have it return the
    // instance of `MoveDialog` so that testing is slightly easier.
    return dialog;
  }

  copySelectedEntry(event) {
    const context = this.fileOperationContext(event);
    let oldPath;
    if (context.fromTree) {
      let entry = this.selectedEntry();
      if (this.roots.includes(entry)) return;
      oldPath = entry?.getPath();
    } else {
      oldPath = context.path;
    }
    if (!oldPath) return;

    let operationResult;
    const CopyDialog = require("./dialogs/copy-dialog");
    let dialog = new CopyDialog(oldPath, {
      copy: async (initialPath, newPath) => {
        try {
          operationResult = await this.fileOperationProcess.run("copy", initialPath, newPath);
          return operationResult;
        } catch (error) {
          operationResult = error;
          throw error;
        }
      },
      willCopy: ({ initialPath, newPath, signal }) =>
        this.fileOperationEvents?.will("willCreate", {
          paths: [newPath],
          signal: this.preparationSignal(signal),
          entries: [
            {
              path: newPath,
              isDirectory: this.operationPathSnapshot(initialPath)?.isDirectory ?? false,
            },
          ],
        }),
      onCopy: async ({ initialPath, newPath, open }) => {
        this.emitter.emit("entry-copied", { initialPath, newPath });
        if (this.fileOperationEvents) {
          const isDirectory = this.operationPathSnapshot(newPath)?.isDirectory ?? false;
          const entries = operationResult?.creates?.length
            ? operationResult.creates
            : [{ path: newPath, isDirectory }];
          await this.fileOperationEvents.did("didCreate", {
            paths: entries.map((entry) => entry.path),
            entries,
          });
        }
        if (open) lumine.workspace.open(newPath);
      },
      onCopyFailed: async ({ initialPath, newPath }) => {
        const entries = operationResult?.creates || [];
        if (entries.length) {
          await this.fileOperationEvents?.did("didCreate", {
            paths: entries.map((entry) => entry.path),
            entries,
          });
        }
        return this.emitter.emit("copy-entry-failed", { initialPath, newPath });
      },
    });
    if (!this.observeOperationDialog(dialog)) return;
    return dialog.attach();
  }

  async removeSelectedEntries(event) {
    const context = this.fileOperationContext(event);
    const activePath = context.path;
    let selectedPaths, selectedEntries;
    if (context.fromTree) {
      selectedPaths = this.selectedPaths();
      selectedEntries = this.getSelectedEntries();
    } else if (activePath) {
      selectedPaths = [activePath];
      selectedEntries = [];
    }
    if ((selectedPaths?.length ?? 0) === 0) return;

    selectedEntries = Array.from(selectedEntries).filter(Boolean);

    // A pinned row stands for a path rather than owning it, so deleting it must
    // unpin rather than touch the disk. Hand those to the section that
    // registered them and drop them from the real delete below; the section
    // root is not a path at all, so it is only ever dropped.
    const pinnedBySection = new Map();
    for (const entry of selectedEntries) {
      if (!entry.special) continue;
      const paths = pinnedBySection.get(entry.section) ?? [];
      paths.push(entry.getPath());
      pinnedBySection.set(entry.section, paths);
    }
    for (const [section, paths] of pinnedBySection) {
      section?.config.onRemove?.(paths);
    }

    selectedEntries = selectedEntries.filter((entry) => !entry.special && !entry.specialRoot);
    if (context.fromTree) selectedPaths = selectedEntries.map((e) => e.getPath());
    if (selectedPaths.length === 0) return;

    for (let root of this.roots) {
      if (selectedPaths.includes(root.getPath())) {
        await lumine.window.confirm({
          message: `The root directory '${root.directory.name}' can't be removed.`,
          buttons: ["OK"],
        });
        return;
      }
    }

    let response = 0;
    if (lumine.config.get("tree-view.confirmDelete")) {
      const confirmation = {
        message:
          selectedPaths.length > DELETE_CONFIRMATION_PATH_LIMIT
            ? `Are you sure you want to delete ${selectedPaths.length} items?`
            : `Are you sure you want to delete the selected ${selectedPaths.length > 1 ? "items" : "item"}?`,
        buttons: ["Move to Trash", "Cancel"],
      };
      if (selectedPaths.length <= DELETE_CONFIRMATION_PATH_LIMIT) {
        confirmation.detail = `You are deleting:\n${selectedPaths.join("\n")}`;
      }
      response = await lumine.window.confirm(confirmation);
    }
    if (response === 0) {
      // Move to Trash
      let failedDeletions = [];
      let deletionPromises = [];
      let deletionPlans = selectedPaths
        .map((selectedPath) => {
          const snapshot = this.operationPathSnapshot(selectedPath);
          return snapshot
            ? {
                path: selectedPath,
                isDirectory: snapshot.isDirectory,
                snapshot,
              }
            : null;
        })
        .filter(Boolean);
      deletionPlans = this.childFirstOperationPlans(deletionPlans, (plan) => plan.path);
      const existingPaths = deletionPlans.map((plan) => plan.path);
      const existingEntries = deletionPlans.map(({ path: entryPath, isDirectory }) => ({
        path: entryPath,
        isDirectory,
      }));
      const signal = this.preparationSignal();
      const isCurrent = () =>
        !signal?.aborted &&
        deletionPlans.every((plan) => this.operationPathIsCurrent(plan.path, plan.snapshot));
      let preparation;
      try {
        preparation = await this.fileOperationEvents?.will("willDelete", {
          paths: existingPaths,
          entries: existingEntries,
          ...(signal && { signal }),
        });
        if (preparation === false || signal?.aborted) return;
        for (const { path: pathToDelete } of deletionPlans) {
          if (this.emitter.emit("will-delete-entry", { pathToDelete }) === false) return;
        }
        if (!deletionPlans.every((plan) => this.operationPathIsCurrent(plan.path, plan.snapshot))) {
          this.reportStaleFileOperation();
          return;
        }
        if (isPreparation(preparation) && !(await commitPreparation(preparation, { isCurrent })))
          return;
        if (!isCurrent()) return;

        const deletedPaths = new Set();
        for (const plan of deletionPlans) {
          const selectedPath = plan.path;
          // Don't delete entries which no longer exist. This can happen, for
          // example, when
          //
          // * the entry is deleted outside the editor before "Move to Trash" is
          //   selected;
          // * a folder and one of its children are both selected for deletion,
          //   but the parent folder is deleted first.
          let meta = { pathToDelete: selectedPath };

          let trashPromise;
          try {
            trashPromise = lumine.shell.trashItem(selectedPath);
          } catch (error) {
            trashPromise = Promise.reject(error);
          }
          let promise = Promise.resolve(trashPromise)
            .then(() => {
              deletedPaths.add(selectedPath);
              try {
                this.emitter.emit("entry-deleted", meta);
              } catch (error) {
                console.error("Unable to update the tree after deleting an entry", error);
              }
            })
            .catch((error) => {
              this.emitter.emit("delete-entry-failed", meta);
              failedDeletions.push({ path: selectedPath, error });
            })
            .finally(() => {
              repoForPath(selectedPath)?.scheduleStatusSnapshotRefresh();
            });

          deletionPromises.push(promise);
        }

        await Promise.allSettled(deletionPromises);

        const deletedEntries = deletionPlans
          .filter((plan) => deletedPaths.has(plan.path))
          .map(({ path: entryPath, isDirectory }) => ({ path: entryPath, isDirectory }));
        if (this.fileOperationEvents && deletedEntries.length) {
          await this.fileOperationEvents.did("didDelete", {
            paths: deletedEntries.map((entry) => entry.path),
            entries: deletedEntries,
          });
        }

        if (failedDeletions.length > 0) {
          const message =
            failedDeletions.length === 1
              ? "Failed to move to Trash"
              : `Failed to move ${failedDeletions.length} entries to Trash`;
          lumine.notifications.addError(message, {
            description: this.formatTrashEnabledMessage(),
            detailCollapsed: failedDeletions.length > 1,
            detail: failedDeletions
              .map(
                ({ path: failedPath, error }) => `Path: ${failedPath}\n${error?.message ?? error}`,
              )
              .join("\n\n"),
            persistent: true,
          });
        }
      } finally {
        await disposePreparation(preparation);
      }
    }
  }

  formatTrashEnabledMessage() {
    switch (process.platform) {
      case "linux":
        return "Do you have permission to delete, and Trash is enabled on the volume where the files are stored?";
      case "darwin":
        return "Is Trash enabled on the volume where the files are stored?";
      case "win32":
        return "Is there a Recycle Bin on the drive where the files are stored?";
    }
  }

  // Public: Copy the path of the selected entry or entries.
  //
  // Write paths to the native clipboard so they can be pasted across windows.
  copySelectedEntries() {
    return this.performCopyOperation("copy");
  }

  // Public: Cut the path of the selected entry or entries.
  //
  // Write paths to the native clipboard so they can be moved across windows.
  cutSelectedEntries() {
    return this.performCopyOperation("cut");
  }

  // Clipboard events cannot carry the copied paths for the tree view: the
  // renderer may not trigger `execCommand("paste")`, and Chromium targets
  // ClipboardEvents at the focused editable element or `document.body`, never
  // at a non-editable panel. Write the payload with the async Clipboard API
  // instead, which registers the format with the operating system.
  performCopyOperation(operation) {
    const paths = this.selectedPaths();
    if (paths.length === 0) return false;

    lumine.clipboard.writeNativeData(paths.join(os.EOL), TREE_VIEW_CLIPBOARD_FORMAT, {
      version: TREE_VIEW_CLIPBOARD_VERSION,
      operation,
      paths,
    });
    return true;
  }

  // Public: Paste a copied or cut item.
  //
  // If a file is selected, the file's parent directory is used as the paste
  // destination.
  async pasteEntries() {
    const targetPath = this.getPasteTargetPath();
    if (!targetPath) return false;

    const clipboardEntry = await this.readTreeClipboardData();
    if (clipboardEntry) {
      return this.pastePaths(clipboardEntry.paths, clipboardEntry.operation, targetPath);
    }

    return lumine.pasteProviders.handlePaste({
      target: { type: "directory", path: targetPath },
    });
  }

  async readTreeClipboardData() {
    const data = await lumine.clipboard.readNativeData(TREE_VIEW_CLIPBOARD_FORMAT);
    if (
      data?.version === TREE_VIEW_CLIPBOARD_VERSION &&
      ["copy", "cut"].includes(data.operation) &&
      Array.isArray(data.paths) &&
      data.paths.length > 0 &&
      data.paths.every((entryPath) => typeof entryPath === "string" && entryPath.length > 0)
    ) {
      return data;
    }
    return null;
  }

  getPasteTargetPath() {
    const selectedEntry = this.selectedEntry();
    if (!selectedEntry) return null;
    const selectedPath = selectedEntry.getPath();
    return selectedEntry.kind === "file" ? path.dirname(selectedPath) : selectedPath;
  }

  async pastePaths(initialPaths, operation, newDirectoryPath) {
    const paths = initialPaths.filter((initialPath) => fs.existsSync(initialPath));
    let results = [];
    if (operation === "copy") {
      const reservedPaths = new Set();
      const plans = paths
        .map((initialPath) => this.planCopyEntry(initialPath, newDirectoryPath, { reservedPaths }))
        .filter(Boolean);
      results = await this.copyPlans(plans);
    } else if (operation === "cut") {
      const plans = paths
        .map((initialPath) => this.planMoveEntry(initialPath, newDirectoryPath))
        .filter(Boolean);
      results = await this.movePlans(plans);
    }
    return results.some((result) => result.success) || operation === "cut";
  }

  add(isCreatingFile, event) {
    let selectedEntry = this.selectedEntry() ?? this.roots[0];
    let selectedPath = selectedEntry?.getPath() ?? "";
    const pane =
      event?.context?.documentPane ??
      lumine.workspace.resolveCommandContext(event ?? this.element).documentPane;

    const AddDialog = require("./dialogs/add-dialog");
    let dialog = new AddDialog(selectedPath, isCreatingFile, {
      willCreate: (payload) =>
        this.fileOperationEvents?.will("willCreate", {
          ...payload,
          signal: this.preparationSignal(payload.signal),
        }),
      didCreate: (payload) => this.fileOperationEvents?.did("didCreate", payload),
    });

    dialog.onDidCreateDirectory(async (createdPath) => {
      await this.revealCreatedPath(createdPath);
      this.emitter.emit("directory-created", { path: createdPath });
    });

    dialog.onDidCreateFile(async ({ path: createdPath, open, openViaLauncher }) => {
      await this.revealCreatedPath(createdPath);
      if (openViaLauncher && !this.destroyed) {
        if (this.launcher) {
          try {
            await this.launcher.open({ path: createdPath, pane });
          } catch (error) {
            lumine.notifications.addWarning("The file was created, but Launcher could not open.", {
              detail: `Path: ${createdPath}\n\n${error.message}`,
              persistent: true,
            });
          }
        } else {
          lumine.notifications.addWarning("The file was created, but Launcher is unavailable.", {
            detail: `Path: ${createdPath}`,
          });
        }
      } else if (open && !openViaLauncher) lumine.workspace.open(createdPath);
      this.emitter.emit("file-created", { path: createdPath });
    });
    if (!this.observeOperationDialog(dialog)) return;
    return dialog.attach();
  }

  removeProjectFolder(event) {
    if (this.multiSelectEnabled()) {
      for (const entry of this.getSelectedEntries()) {
        if (entry.projectRoot) {
          const path = entry.getPath?.();
          if (path) lumine.project.removePath(path);
        }
      }
      return;
    }

    // Remove the targeted project folder (generally this only happens through
    // the context menu)
    let pathToRemove = event.target.closest(".project-root > .header")?.dataset.path;

    // If an entry is selected, remove that entry's project folder
    let selectedRoot = this.selectedEntry();
    while (selectedRoot?.parent) selectedRoot = selectedRoot.parent;
    pathToRemove ??= selectedRoot?.projectRoot ? selectedRoot.getPath() : null;

    // Finally, if only one project folder exists and nothing is selected,
    // remove that folder
    if (!pathToRemove && this.roots.length === 1) {
      pathToRemove = this.roots[0].getPath?.();
    }

    if (pathToRemove) {
      lumine.project.removePath(pathToRemove);
    }
  }

  selectedEntry() {
    return this.lastFocusedEntry && this.selectedEntries.has(this.lastFocusedEntry)
      ? this.lastFocusedEntry
      : (this.getSelectedEntries()[0] ?? null);
  }

  selectEntry(entry) {
    entry = entry?.treeEntry ?? entry;
    if (!entry || this.isEntryFiltered(entry)) return;
    this.scrollNavigation?.interrupt();
    this.selectionGeneration = (this.selectionGeneration || 0) + 1;
    this.addProjectsView?.clearSelection();
    this.lastFocusedEntry = entry;
    for (const selected of this.selectedEntries) {
      if (selected === entry) continue;
      this.selectedEntries.delete(selected);
      selected.syncViews();
    }
    if (!this.selectedEntries.has(entry)) {
      this.selectedEntries.add(entry);
      entry.syncViews();
    }
    this.scheduleStickyHeadersUpdate();
    return entry;
  }

  getSelectedEntries() {
    const visible = [];
    const hidden = [];
    for (const entry of this.selectedEntries) {
      if (this.visibleRows[entry.index] === entry) visible.push(entry);
      else hidden.push(entry);
    }
    visible.sort((a, b) => a.index - b.index);
    return hidden.length ? visible.concat(hidden) : visible;
  }

  selectAll() {
    if (this.previousRows) return [];
    lumine.scrollbars.reveal(this.scroller);
    const rows = this.visibleRows;
    const focused = this.lastFocusedEntry;
    this.addProjectsView?.clearSelection();

    if (rows.length === 0) {
      this.deselect();
      this.lastFocusedEntry = null;
      this.showFullMenu();
      return [];
    }

    const selected = this.selectRange(rows[0], rows.at(-1), { focused });
    this.showMultiSelectMenuIfNecessary();
    return selected;
  }

  deselect(elementsToDeselect) {
    this.selectionGeneration = (this.selectionGeneration || 0) + 1;
    elementsToDeselect ??= this.selectedEntries;
    for (let selected of elementsToDeselect) {
      selected = selected?.treeEntry ?? selected;
      if (!selected) continue;
      this.selectedEntries.delete(selected);
      selected.syncViews();
    }
    if (!this.selectedEntries.size) this.lastFocusedEntry = null;
    else if (!this.selectedEntries.has(this.lastFocusedEntry))
      this.lastFocusedEntry = this.getSelectedEntries()[0];
    this.scheduleStickyHeadersUpdate();
  }

  scrollTop(top = null) {
    if (top !== null) {
      this.setScrollTop(top);
      this.updateStickyHeaderOverlay();
      return this.scroller.scrollTop;
    } else {
      return this.scroller.scrollTop;
    }
  }

  scrollBottom(bottom = null) {
    if (bottom !== null) {
      this.setScrollTop(bottom - this.getContentViewportHeight());
      this.updateStickyHeaderOverlay();
      return this.scroller.scrollTop;
    } else {
      return this.scroller.scrollTop + this.getContentViewportHeight();
    }
  }

  scrollToEntry(entry, center = true) {
    entry = entry?.treeEntry ?? entry;
    if (!entry || entry.index < 0 || this.visibleRows[entry.index] !== entry) return;

    const scrollLeft = this.scrollPosition.left;
    const viewportHeight = this.getContentViewportHeight();
    if (center) {
      this.setScrollTop(
        entry.top - Math.max(this.stickyHeightBefore(entry), (viewportHeight - entry.height) / 2),
      );
    } else {
      const stickyHeight = this.getStickyHeaderLayout().height;
      const visibleTop = this.scrollPosition.top + stickyHeight;
      const visibleBottom = this.scrollPosition.top + viewportHeight;
      if (entry.top < visibleTop) {
        this.setScrollTop(entry.top - this.stickyHeightBefore(entry));
      } else if (entry.top + entry.height > visibleBottom) {
        this.setScrollTop(entry.top + entry.height - viewportHeight);
      }
    }
    this.updateStickyHeaderOverlay();
    this.setScrollLeft(scrollLeft);
  }

  scrollToBottom() {
    if (this.previousRows) return;
    lumine.scrollbars.reveal(this.scroller);
    if (this.roots.length === 0 && !this.selectedEntry()) {
      let controls = this.emptyViewControls();
      return this.selectEmptyViewControl(controls[controls.length - 1]);
    }
    let lastEntry = this.visibleRows[this.visibleRows.length - 1];
    if (lastEntry) {
      this.selectEntry(lastEntry);
      this.scrollToEntry(lastEntry);
    }
  }

  scrollToTop() {
    if (this.previousRows) return;
    lumine.scrollbars.reveal(this.scroller);
    if (this.roots.length === 0 && !this.selectedEntry()) {
      return this.selectEmptyViewControl(this.emptyViewControls()[0]);
    }
    if (this.roots[0]) {
      this.selectEntry(this.roots[0]);
    }
    this.setScrollTop(0);
    this.updateStickyHeaderOverlay();
  }

  pageUp() {
    this.scrollNavigation?.interrupt();
    lumine.scrollbars.reveal(this.scroller);
    this.setScrollTop(this.scrollPosition.top - this.getContentViewportHeight());
    this.updateStickyHeaderOverlay();
  }

  pageDown() {
    this.scrollNavigation?.interrupt();
    lumine.scrollbars.reveal(this.scroller);
    this.setScrollTop(this.scrollPosition.top + this.getContentViewportHeight());
    this.updateStickyHeaderOverlay();
  }

  operationPathSnapshot(filePath) {
    const stat = fs.lstatSyncNoException(filePath);
    if (!stat) return null;
    return {
      dev: stat.dev,
      ino: stat.ino,
      isDirectory: stat.isDirectory(),
      isSymbolicLink: stat.isSymbolicLink(),
      mode: stat.mode,
      size: stat.size,
      birthtimeMs: stat.birthtimeMs,
      ctimeMs: stat.ctimeMs,
      mtimeMs: stat.mtimeMs,
    };
  }

  operationPathIsCurrent(filePath, snapshot) {
    const current = this.operationPathSnapshot(filePath);
    if (!current || !snapshot) return current === snapshot;
    return Object.keys(snapshot).every((key) => current[key] === snapshot[key]);
  }

  operationPlansAreCurrent(plans) {
    return plans.every(
      (plan) =>
        this.operationPathIsCurrent(plan.initialPath, plan.sourceSnapshot) &&
        this.operationPathIsCurrent(plan.newPath, plan.destinationSnapshot),
    );
  }

  reportStaleFileOperation() {
    lumine.notifications.addWarning("A file operation was cancelled because its paths changed", {
      persistent: true,
    });
  }

  reportOperationCleanup(result) {
    if (!result?.cleanupError) return;
    lumine.notifications.addWarning("A file operation left a recoverable temporary path", {
      detail: [result.cleanupPath && `Path: ${result.cleanupPath}`, result.cleanupError]
        .filter(Boolean)
        .join("\n\n"),
      persistent: true,
    });
  }

  planCopyEntry(initialPath, newDirectoryPath, { reservedPaths } = {}) {
    const sourceSnapshot = this.operationPathSnapshot(initialPath);
    if (!sourceSnapshot) return null;
    try {
      // Do not allow copying test/a/ into test/a/b/. A trailing separator
      // prevents false positives such as test/a -> test/ab.
      const realNewDirectoryPath = fs.realpathSync(newDirectoryPath) + path.sep;
      const realInitialPath = fs.realpathSync(initialPath) + path.sep;
      if (
        sourceSnapshot.isDirectory &&
        realNewDirectoryPath.startsWith(realInitialPath) &&
        !fs.isSymbolicLinkSync(initialPath)
      ) {
        lumine.notifications.addWarning("Cannot copy a folder into itself", {
          detail: `Source: ${initialPath}\nDestination directory: ${newDirectoryPath}`,
        });
        return null;
      }
    } catch (error) {
      lumine.notifications.addWarning("Failed to prepare copying", {
        detail: `Source: ${initialPath}\nDestination directory: ${newDirectoryPath}\n\n${error.message}`,
      });
      return null;
    }
    const newPath = getDuplicateCopyPath(initialPath, newDirectoryPath, {
      isDirectory: sourceSnapshot.isDirectory,
      pathExists: (candidatePath) =>
        fs.existsSync(candidatePath) || reservedPaths?.has(candidatePath),
      style: lumine.config.get("tree-view.duplicateCopyNameStyle"),
    });
    reservedPaths?.add(newPath);
    return {
      initialPath,
      newPath,
      newDirectoryPath,
      isDirectory: sourceSnapshot.isDirectory,
      sourceSnapshot,
      destinationSnapshot: this.operationPathSnapshot(newPath),
      reservedPaths,
    };
  }

  planMoveEntry(initialPath, newDirectoryPath) {
    const sourceSnapshot = this.operationPathSnapshot(initialPath);
    if (!sourceSnapshot) return null;
    try {
      // Do not allow moving test/a/ into test/a/b/. A trailing separator
      // prevents false positives such as test/a -> test/ab.
      const realNewDirectoryPath = fs.realpathSync(newDirectoryPath) + path.sep;
      const realInitialPath = fs.realpathSync(initialPath) + path.sep;
      if (
        sourceSnapshot.isDirectory &&
        realNewDirectoryPath.startsWith(realInitialPath) &&
        !fs.isSymbolicLinkSync(initialPath)
      ) {
        lumine.notifications.addWarning("Cannot move a folder into itself", {
          detail: `Source: ${initialPath}\nDestination directory: ${newDirectoryPath}`,
        });
        return null;
      }
    } catch (error) {
      lumine.notifications.addWarning("Failed to prepare moving", {
        detail: `Source: ${initialPath}\nDestination directory: ${newDirectoryPath}\n\n${error.message}`,
      });
      return null;
    }
    const newPath = path.join(newDirectoryPath, path.basename(initialPath));
    return {
      initialPath,
      newPath,
      newDirectoryPath,
      isDirectory: sourceSnapshot.isDirectory,
      sourceSnapshot,
      destinationSnapshot: this.operationPathSnapshot(newPath),
    };
  }

  releaseCopyPlans(plans) {
    for (const plan of plans) plan.reservedPaths?.delete(plan.newPath);
  }

  preparationSignal(signal) {
    const lifetime = this.fileOperationPreparationController?.signal;
    return signal && lifetime ? AbortSignal.any([signal, lifetime]) : signal || lifetime;
  }

  observeOperationDialog(dialog) {
    const signal = this.fileOperationPreparationController?.signal;
    if (!signal) return true;
    if (signal.aborted) {
      dialog.cancel();
      return false;
    }
    const cancel = () => dialog.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    dialog.disposables.add(new Disposable(() => signal.removeEventListener("abort", cancel)));
    return true;
  }

  async runCopyPlan(plan) {
    const { initialPath, newPath, isDirectory } = plan;
    let result;
    try {
      result = await this.fileOperationProcess.run("copy", initialPath, newPath);
    } catch (error) {
      this.emitter.emit("copy-entry-failed", { initialPath, newPath });
      lumine.notifications.addWarning("Failed to copy", {
        detail: `Source: ${initialPath}\nDestination: ${newPath}\n\n${error.message}`,
      });
      return { success: false, creates: error.creates || [] };
    }
    const creates = result?.creates?.length
      ? result.creates
      : result?.cancelled
        ? []
        : [{ path: newPath, isDirectory }];
    if (result?.cancelled) {
      this.emitter.emit("copy-entry-failed", { initialPath, newPath });
      return { success: false, creates };
    }
    try {
      this.emitter.emit("entry-copied", { initialPath, newPath });
      repoForPath(newPath)?.scheduleStatusSnapshotRefresh();
    } catch (error) {
      console.error("Unable to update the tree after copying an entry", error);
    }
    return { success: true, creates };
  }

  async copyPlans(plans) {
    if (!plans.length) return [];
    let preparation;
    const signal = this.preparationSignal();
    const isCurrent = () => !signal?.aborted && this.operationPlansAreCurrent(plans);
    try {
      const entries = plans.map(({ newPath, isDirectory }) => ({ path: newPath, isDirectory }));
      preparation = await this.fileOperationEvents?.will("willCreate", {
        paths: entries.map((entry) => entry.path),
        entries,
        ...(signal && { signal }),
      });
      if (preparation === false || signal?.aborted)
        return plans.map(() => ({ success: false, creates: [] }));
      for (const { initialPath, newPath } of plans) {
        if (this.emitter.emit("will-copy-entry", { initialPath, newPath }) === false)
          return plans.map(() => ({ success: false, creates: [] }));
      }
      if (!this.operationPlansAreCurrent(plans)) {
        this.reportStaleFileOperation();
        return plans.map(() => ({ success: false, creates: [] }));
      }
      if (isPreparation(preparation) && !(await commitPreparation(preparation, { isCurrent })))
        return plans.map(() => ({ success: false, creates: [] }));
      if (!isCurrent()) return plans.map(() => ({ success: false, creates: [] }));

      // Calling every async runner before awaiting any one of them preserves
      // plan order in the serialized worker queue.
      const settled = await Promise.allSettled(plans.map((plan) => this.runCopyPlan(plan)));
      const results = settled.map((entry) =>
        entry.status === "fulfilled"
          ? entry.value
          : { success: false, creates: entry.reason?.creates || [] },
      );
      const created = results.flatMap((result) => result.creates);
      if (this.fileOperationEvents && created.length) {
        await this.fileOperationEvents.did("didCreate", {
          paths: created.map((entry) => entry.path),
          entries: created,
        });
      }
      return results;
    } finally {
      await disposePreparation(preparation);
      this.releaseCopyPlans(plans);
    }
  }

  // Copies an entry from `initialPath` to `newDirectoryPath`. If the entry
  // already exists there, a number is appended to the basename.
  async copyEntry(initialPath, newDirectoryPath, options = {}) {
    const plan = this.planCopyEntry(initialPath, newDirectoryPath, options);
    if (!plan) return false;
    const [result] = await this.copyPlans([plan]);
    return result?.success === true;
  }

  childFirstOperationPlans(plans, pathForPlan) {
    return plans
      .map((plan, index) => ({ plan, index }))
      .sort((left, right) => {
        if (this.operationPathContains(pathForPlan(left.plan), pathForPlan(right.plan))) return 1;
        if (this.operationPathContains(pathForPlan(right.plan), pathForPlan(left.plan))) return -1;
        return left.index - right.index;
      })
      .map(({ plan }) => plan);
  }

  movePlanOrder(plans) {
    // A comparator cannot reliably order a parent and child separated by
    // unrelated selections. Group each path under its closest selected parent.
    const nodes = new Map();
    for (const plan of plans) {
      const source = this.normalizeOperationPath(plan.initialPath);
      if (!nodes.has(source)) nodes.set(source, { plan, children: [] });
    }
    const roots = [];
    for (const [source, node] of nodes) {
      let parent = path.dirname(source);
      while (!nodes.has(parent) && parent !== path.dirname(parent)) parent = path.dirname(parent);
      const owner = parent !== source && nodes.get(parent);
      (owner ? owner.children : roots).push(node);
    }
    const ordered = [];
    const visit = ({ plan, children }) => {
      children.forEach(visit);
      ordered.push(plan);
    };
    roots.forEach(visit);
    return ordered;
  }

  normalizeOperationPath(filePath) {
    const normalized = path.resolve(filePath);
    return fs.isCaseInsensitive() ? normalized.toLowerCase() : normalized;
  }

  operationPathContains(parentPath, childPath) {
    const relative = path.relative(
      this.normalizeOperationPath(parentPath),
      this.normalizeOperationPath(childPath),
    );
    return (
      relative &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  }

  async moveExecutionPathSnapshot(filePath) {
    let stat;
    try {
      stat = await fs.promises.lstat(filePath);
    } catch (error) {
      if (fs.isMissingPathError(error)) return null;
      throw error;
    }
    return {
      dev: stat.dev,
      ino: stat.ino,
      isDirectory: stat.isDirectory(),
      isSymbolicLink: stat.isSymbolicLink(),
      mode: stat.mode,
      size: stat.size,
      birthtimeMs: stat.birthtimeMs,
      ctimeMs: stat.ctimeMs,
      mtimeMs: stat.mtimeMs,
    };
  }

  // On Windows an open file can acquire a new change time while the dialog
  // is open or an earlier move settles. For a fresh rename keep identity,
  // mode, size and mtime. Replacements, links and directories keep all fields.
  freshMoveSourceSnapshot(snapshot) {
    if (
      process.platform !== "win32" ||
      (snapshot.mode & fs.constants.S_IFMT) !== fs.constants.S_IFREG
    )
      return snapshot;
    const { ctimeMs: _ctime, ...guard } = snapshot;
    return guard;
  }

  // Discover the actual destinations of merged children before asking about
  // conflicts. Two distinct top-level targets can still share a child target.
  async collectMoveEntries(entry, sources, destinations) {
    const { initialPath, newPath, sourceSnapshot, destinationSnapshot } = entry;
    if (!sourceSnapshot) throw new Error(`'${initialPath}' no longer exists.`);
    if (!destinationSnapshot) {
      entry.sourceSnapshot = this.freshMoveSourceSnapshot(sourceSnapshot);
      return;
    }
    if (
      sourceSnapshot.dev === destinationSnapshot.dev &&
      sourceSnapshot.ino === destinationSnapshot.ino
    ) {
      const [source, destination] = await Promise.all([
        fs.promises.realpath(initialPath),
        fs.promises.realpath(newPath),
      ]);
      if (this.normalizeOperationPath(source) === this.normalizeOperationPath(destination)) {
        entry.sameFile = true;
        return;
      }
    }
    if (
      !sourceSnapshot.isDirectory ||
      !destinationSnapshot.isDirectory ||
      destinations.isShared(newPath)
    )
      return;

    entry.children = [];
    for (const name of (await fs.promises.readdir(initialPath)).sort()) {
      this.fileOperationPreparationController?.signal.throwIfAborted();
      const source = path.join(initialPath, name);
      if (sources.has(this.normalizeOperationPath(source))) {
        entry.children.push({ initialPath: source, selectedSeparately: true });
        continue;
      }
      const destination = path.join(newPath, name);
      const [from, to] = await Promise.all([
        this.moveExecutionPathSnapshot(source),
        this.moveExecutionPathSnapshot(destination),
      ]);
      const child = {
        initialPath: source,
        newPath: destination,
        sourceSnapshot: from,
        destinationSnapshot: to,
      };
      destinations.reserve(destination);
      entry.children.push(child);
      await this.collectMoveEntries(child, sources, destinations);
    }
  }

  async createMoveExecutionPlan(plan, destinations, removed, retained) {
    const checks = [];
    const actions = [];
    const renames = [];
    const checkedPaths = new Set();
    let skipped = false;

    const addCheck = (filePath, snapshot) => {
      const key = this.normalizeOperationPath(filePath);
      if (checkedPaths.has(key)) return;
      checkedPaths.add(key);
      checks.push({ path: filePath, snapshot });
    };
    const addRename = (
      sourcePath,
      destinationPath,
      sourceSnapshot,
      destinationSnapshot,
      replace,
      sameFile = false,
    ) => {
      const rename = {
        oldPath: sourcePath,
        newPath: destinationPath,
        isDirectory: sourceSnapshot.isDirectory,
      };
      actions.push({
        type: "rename",
        sourcePath,
        destinationPath,
        sourceSnapshot,
        destinationSnapshot,
        replace,
        sameFile,
      });
      renames.push(rename);
    };
    const visit = async (entry) => {
      const { initialPath: sourcePath } = entry;
      const source = this.normalizeOperationPath(sourcePath);
      if (entry.selectedSeparately) {
        // A nested top-level selection is run first. This plan is valid only
        // after that earlier job has removed the selected child.
        if (!removed.has(source)) {
          skipped = true;
          return false;
        }
        addCheck(sourcePath, null);
        return true;
      }

      const destinationPath = entry.sameFile ? entry.newPath : await destinations.resolve(entry);
      const merge = entry.children && destinationPath === entry.newPath;
      // A single directory rename must never carry a skipped selection away.
      if (!destinationPath || (!merge && retained.has(source))) {
        skipped = true;
        return false;
      }
      if (destinationPath !== entry.newPath) {
        entry.newPath = destinationPath;
        entry.destinationSnapshot = null;
        entry.sourceSnapshot = this.freshMoveSourceSnapshot(entry.sourceSnapshot);
      }
      const { sourceSnapshot, destinationSnapshot } = entry;
      addCheck(sourcePath, sourceSnapshot);
      addCheck(destinationPath, destinationSnapshot);

      if (!destinationSnapshot) {
        addRename(sourcePath, destinationPath, sourceSnapshot, destinationSnapshot, false);
        return true;
      }

      if (entry.sameFile) {
        addRename(sourcePath, destinationPath, sourceSnapshot, destinationSnapshot, false, true);
        return true;
      }

      if (merge) {
        let fullyMoved = true;
        for (const child of entry.children) {
          const childOutcome = await visit(child);
          if (childOutcome?.cancelled) return childOutcome;
          if (childOutcome !== true) {
            fullyMoved = false;
          }
        }
        if (fullyMoved) {
          actions.push({ type: "remove-directory", path: sourcePath, snapshot: sourceSnapshot });
        }
        return fullyMoved;
      }

      if (sourceSnapshot.isDirectory !== destinationSnapshot.isDirectory) {
        const error = new Error(`Cannot replace '${destinationPath}' with a different entry type.`);
        error.code = sourceSnapshot.isDirectory ? "ENOTDIR" : "EISDIR";
        throw error;
      }

      const resolution = await this.resolveFileOperationConflict({
        relativePath: path.relative(plan.newDirectoryPath, destinationPath),
        sourcePath,
        destinationPath,
      });
      if (resolution === "cancel") return { cancelled: true };
      if (resolution === "skip") {
        skipped = true;
        return false;
      }
      if (resolution !== "replace") return { cancelled: true };
      addRename(sourcePath, destinationPath, sourceSnapshot, destinationSnapshot, true);
      return true;
    };

    const outcome = await visit(plan);
    if (outcome?.cancelled) return { cancelled: true };
    return {
      version: 1,
      checks,
      actions,
      renames,
      skipped,
      removesRoot: outcome === true,
    };
  }

  async prepareMoveDirectoryChecks(plans) {
    // A preceding job can legitimately change a checked directory's size
    // and timestamps. Check its identity and exact expected contents instead.
    const changes = new Map();
    const record = (filePath, present) => {
      const dir = this.normalizeOperationPath(path.dirname(filePath));
      if (!changes.has(dir)) changes.set(dir, new Map());
      changes.get(dir).set(path.basename(filePath), present);
    };
    for (const { executionPlan } of plans) {
      for (const check of executionPlan.checks) {
        if (!check.snapshot?.isDirectory) continue;
        const updates = changes.get(this.normalizeOperationPath(check.path));
        if (!updates) continue;
        const names = new Set(await fs.promises.readdir(check.path));
        for (const [name, present] of updates) {
          if (present) names.add(name);
          else names.delete(name);
        }
        check.expectedNames = [...names].sort();
        const { size: _size, mtimeMs: _mtime, ctimeMs: _ctime, ...identity } = check.snapshot;
        check.snapshot = identity;
      }
      for (const action of executionPlan.actions) {
        if (action.type === "remove-directory") record(action.path, false);
        else if (!action.sameFile) {
          record(action.sourcePath, false);
          if (!action.destinationSnapshot) record(action.destinationPath, true);
        }
      }
    }
  }

  async prepareMovePlans(plans) {
    const uniquePlans = [];
    const sources = new Set();
    const destinations = new MoveDestinations(
      (filePath) => this.normalizeOperationPath(filePath),
      (filePath) => this.moveExecutionPathSnapshot(filePath),
    );
    for (const plan of this.movePlanOrder(plans)) {
      const source = this.normalizeOperationPath(plan.initialPath);
      sources.add(source);
      destinations.reserve(plan.newPath);
      if (source !== this.normalizeOperationPath(plan.newPath)) uniquePlans.push({ ...plan });
    }

    const signal = this.preparationSignal();
    let current;
    try {
      for (const plan of uniquePlans) {
        current = plan;
        await this.collectMoveEntries(plan, sources, destinations);
      }
      if (signal?.aborted) return null;
      if (destinations.conflicts.size) {
        if (!(await destinations.confirm()) || signal?.aborted) return null;
        if (!this.operationPlansAreCurrent(uniquePlans)) {
          this.reportStaleFileOperation();
          return null;
        }
      }

      const prepared = [];
      const removed = new Set();
      const retained = new Set();
      for (const plan of uniquePlans) {
        current = plan;
        const executionPlan = await this.createMoveExecutionPlan(
          plan,
          destinations,
          removed,
          retained,
        );
        if (executionPlan.cancelled || signal?.aborted) return null;
        const source = this.normalizeOperationPath(plan.initialPath);
        if (executionPlan.removesRoot) {
          removed.add(source);
        } else {
          for (let dir = path.dirname(source); !retained.has(dir); dir = path.dirname(dir)) {
            retained.add(dir);
          }
        }
        if (!executionPlan.actions.length) continue;
        delete plan.children;
        prepared.push({ ...plan, executionPlan });
      }
      if (prepared.length > 1) await this.prepareMoveDirectoryChecks(prepared);
      return signal?.aborted ? null : prepared;
    } catch (error) {
      if (signal?.aborted) return null;
      lumine.notifications.addWarning("Failed to prepare moving", {
        detail: `Source: ${current.initialPath}\nDestination: ${current.newPath}\n\n${error.message}`,
      });
      return null;
    }
  }

  async runMovePlan(plan) {
    const { initialPath, newPath, isDirectory, executionPlan } = plan;
    let result;
    try {
      result = await this.runFileMove(initialPath, newPath, { executionPlan });
      this.reportOperationCleanup(result);
    } catch (error) {
      this.reportOperationCleanup(error);
      try {
        if (error.renames?.length) {
          this.refreshSpecialRoots();
        }
        this.emitter.emit("move-entry-failed", { initialPath, newPath });
      } catch (uiError) {
        console.error("Unable to update the tree after a partial move", uiError);
      }
      lumine.notifications.addWarning("Failed to move", {
        detail: `Source: ${initialPath}\nDestination: ${newPath}\n\n${error.message}`,
      });
      return {
        success: false,
        renames: error.renames || [],
        creates: error.creates || [],
      };
    }
    const renames = result?.renames?.length
      ? result.renames
      : result?.moved
        ? executionPlan?.renames || [{ oldPath: initialPath, newPath, isDirectory }]
        : [];
    const creates = result?.creates || [];
    if (result?.cancelled || result?.skipped) {
      try {
        if (renames.length || result.partial) {
          this.refreshSpecialRoots();
        }
        this.emitter.emit("move-entry-failed", { initialPath, newPath });
      } catch (error) {
        console.error("Unable to update the tree after a partial move", error);
      }
      return { success: !result.cancelled, renames, creates };
    }
    try {
      this.emitter.emit("entry-moved", { initialPath, newPath });
    } catch (error) {
      console.error("Unable to update the tree after moving an entry", error);
    }
    return { success: true, renames, creates };
  }

  async movePlans(plans) {
    if (!plans.length) return [];
    const preparedPlans = await this.prepareMovePlans(plans);
    if (!preparedPlans?.length) {
      return plans.map(() => ({ success: false, renames: [], creates: [] }));
    }
    plans = preparedPlans;
    const signal = this.preparationSignal();
    const isCurrent = () => !signal?.aborted && this.operationPlansAreCurrent(plans);
    let preparation;
    try {
      const files = plans.flatMap(({ executionPlan }) => executionPlan.renames);
      preparation = await this.fileOperationEvents?.will("willRename", {
        files,
        updateReferences: false,
        ...(signal && { signal }),
      });
      if (preparation === false || signal?.aborted)
        return plans.map(() => ({ success: false, renames: [], creates: [] }));
      for (const { initialPath, newPath } of plans) {
        if (this.emitter.emit("will-move-entry", { initialPath, newPath }) === false)
          return plans.map(() => ({ success: false, renames: [], creates: [] }));
      }
      if (!this.operationPlansAreCurrent(plans)) {
        this.reportStaleFileOperation();
        return plans.map(() => ({ success: false, renames: [], creates: [] }));
      }
      if (isPreparation(preparation) && !(await commitPreparation(preparation, { isCurrent })))
        return plans.map(() => ({ success: false, renames: [], creates: [] }));
      if (!isCurrent()) return plans.map(() => ({ success: false, renames: [], creates: [] }));

      // Each move waits for its workspace transaction before reaching the worker.
      // Starting them together lets a parent's ready transaction overtake its
      // child, even though the worker itself runs one operation at a time.
      const results = [];
      for (const plan of plans) {
        try {
          results.push(await this.runMovePlan(plan));
        } catch (error) {
          results.push({
            success: false,
            renames: error?.renames || [],
            creates: error?.creates || [],
          });
        }
      }
      const renamed = results.flatMap((result) => result.renames);
      if (this.fileOperationEvents && renamed.length) {
        await this.fileOperationEvents.did("didRename", { files: renamed });
      }
      const created = results.flatMap((result) => result.creates);
      if (this.fileOperationEvents && created.length) {
        await this.fileOperationEvents.did("didCreate", {
          paths: created.map((entry) => entry.path),
          entries: created,
        });
      }
      return results;
    } finally {
      await disposePreparation(preparation);
    }
  }

  // Moves an entry from `initialPath` to `newDirectoryPath`.
  async moveEntry(initialPath, newDirectoryPath) {
    const plan = this.planMoveEntry(initialPath, newDirectoryPath);
    if (!plan) return false;
    const [result] = await this.movePlans([plan]);
    return result?.success === true;
  }

  async runFileMove(initialPath, newPath, options = {}) {
    const planned = options.executionPlan?.renames || [
      {
        oldPath: initialPath,
        newPath,
        isDirectory: this.operationPathSnapshot(initialPath)?.isDirectory === true,
      },
    ];
    const transaction = lumine.workspace.beginFileMove(planned);
    // Only a rename within the same listing carries its selected row along.
    // Moving between folders never expands or scrolls to the destination.
    const renamed = [];
    if (path.dirname(initialPath) === path.dirname(newPath)) {
      for (const entry of this.selectedEntries ?? []) {
        if (entry.getPath() === initialPath) {
          entry.renameTarget = newPath;
          renamed.push(entry);
        }
      }
    }
    let moves = [];
    let result;
    let failure;
    try {
      await transaction.ready;
      result = await this.fileOperationProcess.run("move", initialPath, newPath, {
        ...options,
        // A paused queue can leave the original paths live indefinitely.
        onWillRun: () => {
          moves = repositoryStatusObserver.beginMove(planned);
        },
      });
    } catch (error) {
      result = error;
      failure = error;
    }
    const confirmed = result?.renames ?? [];
    if (
      !confirmed.some(
        ({ oldPath, newPath: target }) => oldPath === initialPath && target === newPath,
      )
    ) {
      for (const entry of renamed) entry.renameTarget = null;
    }
    this.retargetingMoves?.add(confirmed);
    try {
      await transaction.complete(confirmed);
    } catch (completionError) {
      failure =
        result instanceof Error && result !== completionError
          ? new AggregateError(
              [result, completionError],
              `${result.message}\n\nUnable to reconcile the move: ${completionError.message}`,
              { cause: result },
            )
          : completionError;
      // Disk changes remain authoritative when updating open documents or
      // repositories fails, so completion notifications must retain them.
      failure.renames = result?.renames || [];
      failure.creates = result?.creates || [];
      for (const property of [
        "code",
        "partial",
        "cancelled",
        "skipped",
        "cleanupError",
        "cleanupPath",
      ]) {
        if (result?.[property] !== undefined) failure[property] = result[property];
      }
    } finally {
      this.retargetingMoves?.delete(confirmed);
    }
    repositoryStatusObserver.completeMove(moves, result);
    if (failure) throw failure;
    return result;
  }

  onMouseDown(event) {
    let entryToSelect = this.treeEntryForElement(event.target);
    if (!entryToSelect) return;
    event.stopPropagation();

    // Middle-click: select and focus, prevent auto-scroll
    if (event.button === 1) {
      event.preventDefault();
      this.selectEntry(entryToSelect);
      this.showFullMenu();
      this.focus();
      return;
    }

    const openingAction = openingActionForMouseEvent(event, entryToSelect);
    if (openingAction) {
      this.selectEntryForOpening(entryToSelect, openingAction);
      return;
    }

    let cmdKey = event.metaKey || (event.ctrlKey && process.platform !== "darwin");
    // return early if clicking on a selected entry
    if (this.selectedEntries.has(entryToSelect)) {
      // mouse right click or ctrl click as right click on darwin platforms
      if (event.button === 2 || (event.ctrlKey && process.platform === "darwin")) {
        return;
      } else {
        let shiftKey = event.shiftKey;
        this.selectOnMouseUp = { shiftKey, cmdKey };
        return;
      }
    }
    if (event.shiftKey && cmdKey) {
      // select continuous from this.lastFocusedEntry but leave others
      this.selectContinuousEntries(entryToSelect, false);
      this.showMultiSelectMenuIfNecessary();
    } else if (event.shiftKey) {
      // select continuous from this.lastFocusedEntry and deselect rest
      this.selectContinuousEntries(entryToSelect);
      this.showMultiSelectMenuIfNecessary();
      // only allow ctrl click for multi selection on non-darwin systems
    } else if (cmdKey) {
      this.selectMultipleEntries(entryToSelect);
      this.showMultiSelectMenuIfNecessary();
    } else {
      this.selectEntry(entryToSelect);
      this.showFullMenu();
    }
  }

  onMouseUp(event) {
    if (!this.selectOnMouseUp) return;
    let { shiftKey, cmdKey } = this.selectOnMouseUp;
    this.selectOnMouseUp = null;

    let entryToSelect = this.treeEntryForElement(event.target);
    if (!entryToSelect) return;
    event.stopPropagation();

    if (shiftKey && cmdKey) {
      // select continuous from this.lastFocusedEntry but leave others
      this.selectContinuousEntries(entryToSelect, false);
      this.showMultiSelectMenuIfNecessary();
    } else if (shiftKey) {
      // select continuous from this.lastFocusedEntry and deselect rest
      this.selectContinuousEntries(entryToSelect);
      this.showMultiSelectMenuIfNecessary();
      // only allow ctrl click for multi selection on non darwin systems
    } else if (cmdKey) {
      this.deselect([entryToSelect]);
      this.showMultiSelectMenuIfNecessary();
    } else {
      this.selectEntry(entryToSelect);
      this.showFullMenu();
    }
  }

  // Public: Return an array of paths from all selected items.
  //
  // Example:
  //
  //     this.selectedPaths()
  //     => ['selected/path/one', 'selected/path/two', 'selected/path/three']
  //
  // Returns Array of selected item paths.
  selectedPaths() {
    // A section header is a label the tree addresses with a synthetic URI, not
    // a path on disk. Every consumer of this list wants paths.
    return Array.from(this.getSelectedEntries())
      .filter((entry) => !entry.specialRoot)
      .map((entry) => entry.getPath());
  }

  // Public: Selects items within a range defined by a currently selected entry
  // and a new given entry. This is Shift+click functionality.
  selectContinuousEntries(entry, deselectOthers = true) {
    return this.selectRange(this.lastFocusedEntry ?? this.selectedEntry() ?? entry, entry, {
      deselectOthers,
    });
  }

  // Public: Selects every visible row between two entries, inclusive.
  //
  // The range is taken over the rows on screen rather than over one parent's
  // children: a project root, a section header and a file are all just rows to
  // whoever is dragging a selection across them, and every consumer of the
  // selection — copy, cut, remove, the multi-select menu — takes an arbitrary
  // set of paths already. The old same-parent rule made a range starting on a
  // root select nothing at all.
  //
  // Returns an Array of the selected entries.
  selectRange(fromEntry, toEntry, { deselectOthers = true, focused } = {}) {
    const from = fromEntry?.treeEntry ?? fromEntry;
    const to = toEntry?.treeEntry ?? toEntry;
    const rows = this.visibleRows;
    if (!from || !to || rows[from.index] !== from || rows[to.index] !== to) return [];
    this.scrollNavigation?.interrupt();
    if (this.destroyed || this.visibleRows !== rows) return [];
    this.selectionGeneration = (this.selectionGeneration || 0) + 1;

    const start = Math.min(from.index, to.index);
    const end = Math.max(from.index, to.index);
    const entries = rows.slice(start, end + 1);
    // Keep overlapping rows selected throughout the gesture. Deselecting
    // everything first exposed an empty selection to services on every step.
    if (deselectOthers) {
      for (const entry of this.selectedEntries) {
        if (entry.index >= start && entry.index <= end && rows[entry.index] === entry) continue;
        this.selectedEntries.delete(entry);
        entry.syncViews();
      }
    }
    for (const entry of entries) {
      if (this.selectedEntries.has(entry)) continue;
      this.selectedEntries.add(entry);
      entry.syncViews();
    }
    // The row the range grew from is the one the next keystroke sweeps from,
    // whichever end of the range it sits at.
    this.lastFocusedEntry = focused && this.selectedEntries.has(focused) ? focused : from;
    this.scheduleStickyHeadersUpdate();
    return entries;
  }

  // Public: Selects an entry without clearing previously selected items. This
  // is Cmd+click functionality.
  selectMultipleEntries(entry) {
    entry = entry?.treeEntry ?? entry;
    if (!entry) return;
    this.selectionGeneration = (this.selectionGeneration || 0) + 1;
    if (this.selectedEntries.has(entry)) {
      this.selectedEntries.delete(entry);
      if (this.lastFocusedEntry === entry) {
        this.lastFocusedEntry = this.getSelectedEntries()[0] ?? null;
      }
    } else {
      this.selectedEntries.add(entry);
      this.lastFocusedEntry = entry;
    }
    entry.syncViews();
    this.scheduleStickyHeadersUpdate();
    return entry;
  }

  getSelectionSnapshot() {
    return this.selectionSnapshot ?? EMPTY_SELECTION;
  }

  onDidChangeSelection(callback) {
    return this.emitter.on("did-change-selection", callback);
  }

  updateSelectionSnapshot() {
    if (!this.selectedEntries || !this.emitter || this.destroyed) return;
    if (this.list && this.stickyHeaderList) this.showMultiSelectMenuIfNecessary();
    const selected = Array.from(this.selectedEntries)
      .filter((entry) => !entry.specialRoot && entry.getPath())
      .sort((left, right) => left.index - right.index);
    const previous = this.getSelectionSnapshot();
    let changed = previous.entries.length !== selected.length;
    const entries = selected.map((entry, index) => {
      const path = entry.getPath();
      const kind = entry.kind;
      const projectRoot = Boolean(entry.projectRoot);
      const removable = !projectRoot && (!entry.special || Boolean(entry.section?.config.onRemove));
      const old = previous.entries[index];
      if (
        old?.path === path &&
        old.kind === kind &&
        old.projectRoot === projectRoot &&
        old.removable === removable
      )
        return old;
      changed = true;
      return Object.freeze({ path, kind, projectRoot, removable });
    });
    const primary = entries[Math.max(0, selected.indexOf(this.lastFocusedEntry))] ?? null;
    if (!changed && previous.primary === primary) return;
    this.selectionSnapshot = Object.freeze({
      count: entries.length,
      removableCount: entries.filter((entry) => entry.removable).length,
      directoryCount: entries.filter((entry) => entry.kind === "directory").length,
      paths: Object.freeze(entries.map((entry) => entry.path)),
      entries: Object.freeze(entries),
      primary,
    });
    this.emitter.emit("did-change-selection", this.selectionSnapshot);
    lumine.commands.invalidateAvailability();
  }

  // Public: Toggle the `full-menu` class on the main list element to display
  // the full context menu.
  showFullMenu() {
    this.updateSelectionMenu(false);
  }

  // A pinned row and a section header stand for paths rather than owning them,
  // so the menu items that write to disk have nothing to act on. Mark the
  // selection so the menu definitions can opt out of offering them.
  updateSelectionMenu(multiple) {
    let special = this.selectedEntries.size > 0;
    let allRoots = multiple;
    for (const entry of this.selectedEntries) {
      if (!entry.special && !entry.specialRoot) special = false;
      if (!entry.projectRoot) allRoots = false;
      if (!special && !allRoots) break;
    }
    for (const list of [this.list, this.stickyHeaderList]) {
      list.classList.toggle("full-menu", !multiple);
      list.classList.toggle("multi-select", multiple);
      list.classList.toggle("all-roots-selected", allRoots);
      list.classList.toggle("special-select", special);
    }
  }

  // Toggle the `multi-select` class on the main list element to display the
  // context menu with only the items that make sense for multi-select
  // functionality.
  showMultiSelectMenu() {
    this.updateSelectionMenu(true);
  }

  showMultiSelectMenuIfNecessary() {
    this.updateSelectionMenu(this.selectedEntries.size > 1);
  }

  // Public: Check for the `multi-select` class on the main list.
  //
  // Returns Boolean
  multiSelectEnabled() {
    return this.list.classList.contains("multi-select");
  }

  // A directory can have both a scrolling row and a sticky copy. Only the
  // row under the pointer owns the preview. Selection belongs to the model.
  setDropTargetRow(row) {
    if (row?.treeEntry?.retired || this.dragLayout?.sourceRetired) row = null;
    if (this.dropTargetRow === row) return;
    this.dropTargetRow?.classList.remove("drag-over");
    this.dropTargetRow = row;
    row?.classList.add("drag-over");
  }

  trackDrag(event) {
    if (this.destroyed) return false;
    const projectRoots = this.rootDragAndDrop.isDragging(event);
    if (!projectRoots && !this.isLumineTreeViewEvent(event)) return false;
    this.dragLayout ??= new DragLayout(this);
    this.dragLayout.leaveFrame.cancel();
    // Root reordering owns its insertion marker and drop handler.
    return !projectRoots;
  }

  onDragEnter(event) {
    if (!this.trackDrag(event)) return;
    const row = event.target.closest(".entry.directory");
    this.setDropTargetRow(row);
    if (row) event.stopPropagation();
  }

  onDragLeave(event) {
    this.dragLayout?.leave(event);
    const row = this.dropTargetRow;
    if (!row || !row.contains(event.target)) return;
    event.stopPropagation();
    if (!row.contains(event.relatedTarget)) this.setDropTargetRow(null);
  }

  // Handle entry name object dragstart event.
  onDragStart(event) {
    if (this.destroyed) return;
    this.setDropTargetRow(null);
    this.selectOnMouseUp = null;
    let entry = this.treeEntryForElement(event.target);
    if (!entry) return;
    event.stopPropagation();
    this.dragSource = entry;
    if (this.rootDragAndDrop.canDragStart(event)) {
      return this.rootDragAndDrop.onDragStart(event);
    }
    const document = event.target.ownerDocument;
    const dragImage = document.createElement("ol");
    dragImage.classList.add("entries", "list-tree");
    dragImage.style.position = "absolute";
    dragImage.style.top = `0px`;
    dragImage.style.left = `0px`;
    // Ensure the cloned file name element is rendered on a separate GPU
    // layer to prevent overlapping elements located at (0px, 0px) from
    // being used as the drag image.
    dragImage.style.willChange = "transform";
    let initialPaths = [];
    const filePaths = [];
    const workspaceItems = [];
    for (let target of this.getSelectedEntries()) {
      let entryPath = target.getPath();
      let parentSelected = target.parent;
      while (parentSelected && !this.selectedEntries.has(parentSelected)) {
        parentSelected = parentSelected.parent;
      }
      if (!parentSelected) {
        initialPaths.push(entryPath);
        if (target.kind === "file") filePaths.push(entryPath);
        workspaceItems.push({ type: target.kind, path: entryPath });
        let temporaryView = null;
        let sourceElement = this.elementForTreeEntry(target);
        if (!sourceElement) {
          temporaryView = new TreeRowView(this, target.kind);
          sourceElement = temporaryView.bind(target);
        }
        let newElement = sourceElement.cloneNode(true);
        for (let [key, value] of Object.entries(getStyleObject(sourceElement))) {
          if (value === "") continue;
          newElement.style[key] = value;
        }
        newElement.style.paddingLeft = "1em";
        newElement.style.paddingRight = "1em";
        dragImage.append(newElement);
        temporaryView?.destroy();
      }
    }
    this.dragImage?.remove();
    this.dragImage = dragImage;
    document.body.appendChild(dragImage);
    this.dragImageFrame.schedule(document.defaultView, () => {
      dragImage.remove();
      this.dragImage = null;
    });
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setDragImage(dragImage, 0, 0);
    event.dataTransfer.setData("initialPaths", JSON.stringify(initialPaths));
    if (workspaceItems.length > 0) {
      lumine.workspaceDrops.write(event.dataTransfer, {
        kind: "tree-entries",
        effect: "copyMove",
        allowedLocations: ["center"],
        source: { windowId: lumine.window.getId() },
        items: workspaceItems,
      });
    }
    if (filePaths.length > 0) {
      event.dataTransfer.setData("text/plain", filePaths.join("\n"));
      event.dataTransfer.setData(
        "text/uri-list",
        filePaths
          .map((filePath) =>
            !path.isAbsolute(filePath) && URL.canParse(filePath)
              ? filePath
              : pathToFileURL(filePath).href,
          )
          .join("\r\n"),
      );
    }
  }

  // Handle entry dragover event; reset default dragover actions.
  onDragOver(event) {
    if (!this.trackDrag(event)) return;
    const entryElement = event.target.closest(".entry.directory");
    const entry = this.treeEntryForElement(entryElement);
    this.setDropTargetRow(entryElement);
    if (entry?.retired || this.dragLayout.sourceRetired) {
      event.dataTransfer.dropEffect = "none";
      event.stopPropagation();
      return;
    }
    // Native folders can become project roots anywhere in the tree, including
    // its empty scroll area. Keep the document's drag guard from rejecting them.
    const nativeDrag =
      lumine.workspaceDrops.inspect(event.dataTransfer)?.kind === "native-paths" ||
      Array.from(event.dataTransfer.types || []).includes("Files");
    if (!entry && !nativeDrag) return;
    event.preventDefault();
    event.stopPropagation();
    if (nativeDrag) {
      const copy =
        !entry ||
        entry.specialRoot ||
        hasOnlyDroppedDirectories(event.dataTransfer) ||
        (process.platform === "darwin" ? event.altKey : event.ctrlKey);
      event.dataTransfer.dropEffect = copy ? "copy" : "move";
    }
  }

  // Handle entry drop event.
  async onDrop(event) {
    this.setDropTargetRow(null);
    const entryElement = event.target.closest(".entry.directory");
    const entry = this.treeEntryForElement(entryElement);
    if (this.rootDragAndDrop.isDragging(event) || !this.isLumineTreeViewEvent(event)) return;
    if (!DragLayout.isCurrent(entry) || (this.dragLayout && !this.dragLayout.sourcesAreCurrent())) {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "none";
      return;
    }
    // Snapshot native paths while FileList is still readable. OS directories
    // add project roots; only files participate in directory copy/move drops.
    if (event.dataTransfer.files?.length) {
      event.preventDefault();
      event.stopPropagation();
      const droppedPaths = Array.from(event.dataTransfer.files, getPathForDroppedFile).filter(
        Boolean,
      );
      const classified = await Promise.all(
        [...new Set(droppedPaths)].map(async (droppedPath) => {
          try {
            const stats = await fs.promises.stat(droppedPath);
            return { path: droppedPath, directory: stats.isDirectory() };
          } catch {
            return null;
          }
        }),
      );
      const directoryPaths = classified
        .filter((dropped) => dropped?.directory)
        .map((dropped) => dropped.path);
      if (directoryPaths.length > 0) lumine.project.addPaths(directoryPaths);
      const filePaths = classified
        .filter((dropped) => dropped && !dropped.directory)
        .map((dropped) => dropped.path);
      const destination = !entry?.specialRoot && entry?.getPath?.();
      if (filePaths.length > 0 && destination && !this.destroyed && DragLayout.isCurrent(entry)) {
        const operation = (process.platform === "darwin" ? event.altKey : event.ctrlKey)
          ? "copy"
          : "cut";
        await this.pastePaths(filePaths, operation, destination);
      }
      return;
    }
    if (entry) {
      event.preventDefault();
      event.stopPropagation();

      // Dropping on a section header means "add these to that section"; the
      // section owns what that does. A folder pinned inside the section is a
      // real directory, so it falls through and accepts an ordinary move.
      if (entry.specialRoot) {
        let initialPaths = event.dataTransfer.getData("initialPaths");
        if (initialPaths) {
          entry.section?.config.onDrop?.(JSON.parse(initialPaths));
        }
        return;
      }

      let newDirectoryPath = entry.getPath?.();
      if (!newDirectoryPath) return false;

      // Native file-copy gestures use Option on macOS and Control on Windows/Linux.
      const operation = (process.platform === "darwin" ? event.altKey : event.ctrlKey)
        ? "copy"
        : "cut";
      let initialPaths = event.dataTransfer.getData("initialPaths");
      if (initialPaths) {
        // Drop event from the editor
        initialPaths = JSON.parse(initialPaths);
        if (initialPaths.includes(newDirectoryPath)) return;

        // Use the clipboard's tree order for moves, so the same item keeps
        // the original name whether dragged or cut. Preserve copy ordering.
        const orderedPaths = operation === "cut" ? initialPaths : initialPaths.reverse();
        await this.pastePaths(orderedPaths, operation, newDirectoryPath);
      }
    }
  }

  isLumineTreeViewEvent(event) {
    for (let item of event.dataTransfer.items || []) {
      if (item.kind === "file") return true;
    }
    const kind = lumine.workspaceDrops.inspect(event.dataTransfer)?.kind;
    return (
      kind === "tree-entries" ||
      kind === "native-paths" ||
      Array.from(event.dataTransfer.types || []).includes("Files")
    );
  }

  isVisible() {
    return this.element.offsetWidth !== 0 || this.element.offsetHeight !== 0;
  }
}

function hasOnlyDroppedDirectories(dataTransfer) {
  const items = Array.from(dataTransfer.items || []).filter((item) => item.kind === "file");
  return (
    items.length > 0 &&
    items.every((item) => {
      try {
        const getEntry = item.getAsEntry || item.webkitGetAsEntry;
        return getEntry?.call(item)?.isDirectory === true;
      } catch {
        // Entry details may be hidden until drop. A directory target can also
        // accept files, so retain its modifier-selected file operation.
        return false;
      }
    })
  );
}

function getPathForDroppedFile(file) {
  if (typeof webUtils?.getPathForFile === "function") {
    try {
      const filePath = webUtils.getPathForFile(file);
      if (filePath) return filePath;
    } catch {
      // Spec fakes and older call sites may still provide a path property instead.
    }
  }

  return file.path;
}

module.exports = TreeView;
