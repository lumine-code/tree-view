const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const IgnoredNames = require("../../lib/entries/ignored-names");

function matcherFor(ignoredNames) {
  lumine.config.set("core.ignoredNames", ignoredNames);
  return new IgnoredNames("proj");
}

describe("IgnoredNames", () => {
  it("uses the listed parent for root files and keeps the full path below it", (t) => {
    const ignored = matcherFor(["/hidden.png", "one/two/nested.png"]);
    const nested = path.join("proj", "one", "two");
    const relative = t.mock.method(path, "relative");
    assert.equal(ignored.matches(path.join("proj", "hidden.png"), "proj"), true);
    assert.equal(ignored.matches(path.join("proj", "visible.png"), "proj"), false);
    assert.equal(relative.mock.callCount(), 0);
    assert.equal(ignored.matches(path.join(nested, "hidden.png"), nested), false);
    assert.equal(ignored.matches(path.join(nested, "nested.png"), nested), true);
    assert.equal(ignored.matches(path.join(nested, "nested.png")), true);
  });

  it("matches a bare name anywhere in a path", () => {
    const ignored = matcherFor([".git"]);

    assert.equal(ignored.matches(path.join("proj", ".git")), true);
    assert.equal(ignored.matches(path.join("proj", "src", "main.js")), false);
  });

  // minimatch's `matchBase` applied only to patterns without a slash, so a
  // pattern with one has to be matched against the whole path. Mapping it to an
  // unconditional `basename` stopped these from ever matching.
  it("matches a pattern that contains a slash against the whole path", () => {
    const ignored = matcherFor(["**/node_modules/**"]);

    assert.equal(ignored.matches("proj/node_modules/dep/index.js"), true);
    assert.equal(ignored.matches("proj/src/index.js"), false);
  });

  it("matches dotfiles", () => {
    const ignored = matcherFor([".DS_Store"]);

    assert.equal(ignored.matches(path.join("proj", ".DS_Store")), true);
  });

  it("accepts a single name given as a string", () => {
    lumine.config.set("core.ignoredNames", ".git");
    const ignored = new IgnoredNames("proj");

    assert.equal(ignored.matches(path.join("proj", ".git")), true);
  });

  it("matches nothing when the list is empty", () => {
    const ignored = matcherFor([]);

    assert.equal(ignored.matches(path.join("proj", ".git")), false);
  });

  it("skips a pattern it cannot parse instead of throwing", () => {
    const ignored = matcherFor(["***/[", "*.log"]);

    assert.equal(ignored.matches(path.join("proj", "debug.log")), true);
  });
});
