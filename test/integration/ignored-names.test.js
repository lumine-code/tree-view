const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const IgnoredNames = require("../../lib/entries/ignored-names");

function matcherFor(ignoredNames) {
  lumine.config.set("core.ignoredNames", ignoredNames);
  return new IgnoredNames("proj");
}

describe("IgnoredNames", () => {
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
