const { getFullExtension } = require("../helpers");

// Reserve the original names of the whole batch before assigning any suffix.
// A later explicit "file (2).txt" must take precedence over a generated one.
module.exports = class MoveDestinations {
  constructor(normalize, snapshot) {
    this.normalize = normalize;
    this.snapshot = snapshot;
    this.reserved = new Set();
    this.conflicts = new Map();
    this.claimed = new Set();
    this.nextIndex = new Map();
  }

  reserve(destination) {
    const key = this.normalize(destination);
    if (this.reserved.has(key)) this.conflicts.set(key, destination);
    this.reserved.add(key);
  }

  isShared(destination) {
    return this.conflicts.has(this.normalize(destination));
  }

  async confirm() {
    const examples = [];
    for (const destination of this.conflicts.values()) {
      examples.push(destination);
      if (examples.length === 3) break;
    }
    if (this.conflicts.size > examples.length) examples.push("…");
    const choice = await lumine.window.confirm({
      message: "Multiple items would have the same name in the destination folder",
      detail: [
        examples.join("\n"),
        "Choose “Keep all” to add numbers like (2) to conflicting names. Choose “Skip conflicts” to move only items with unique, available names.",
      ].join("\n\n"),
      buttons: ["Keep all", "Skip conflicts", "Cancel"],
      cancelId: 2,
    });
    if (choice !== 0 && choice !== 1) return false;
    this.skip = choice === 1;
    return true;
  }

  async resolve(entry) {
    const { newPath, sourceSnapshot, destinationSnapshot } = entry;
    if (!this.conflicts.size) return newPath;
    const key = this.normalize(newPath);
    const shared = this.conflicts.has(key);
    // An ordinary folder merge still resolves its children independently.
    if (!shared && (!destinationSnapshot || entry.children)) return newPath;
    if (this.skip) return null;
    if (!destinationSnapshot && !this.claimed.has(key)) {
      this.claimed.add(key);
      return newPath;
    }

    const extension = sourceSnapshot.isDirectory ? "" : getFullExtension(newPath);
    const base = newPath.slice(0, newPath.length - extension.length);
    let index = this.nextIndex.get(key) ?? 2;
    for (;;) {
      const candidate = `${base} (${index++})${extension}`;
      const candidateKey = this.normalize(candidate);
      if (this.reserved.has(candidateKey) || (await this.snapshot(candidate))) continue;
      this.nextIndex.set(key, index);
      this.reserved.add(candidateKey);
      return candidate;
    }
  }
};
