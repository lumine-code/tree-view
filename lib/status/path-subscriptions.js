// Most paths have one subscriber. Only overlapping projects, pinned copies
// and replacements in flight need a collection for the same path.
module.exports = class PathSubscriptions extends Map {
  add(key, subscriber) {
    const current = this.get(key);
    if (!current) this.set(key, subscriber);
    else if (current instanceof Set) current.add(subscriber);
    else if (current !== subscriber) this.set(key, new Set([current, subscriber]));
  }

  remove(key, subscriber) {
    const current = this.get(key);
    if (current === subscriber) this.delete(key);
    else if (current instanceof Set && current.delete(subscriber) && current.size === 1)
      this.set(key, current.values().next().value);
  }

  subscribers(key) {
    const current = this.get(key);
    if (!current) return [];
    return current instanceof Set ? current : [current];
  }
};
