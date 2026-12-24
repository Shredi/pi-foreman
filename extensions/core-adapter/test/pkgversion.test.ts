// The version rule of the package update check (pkgversion.ts): semver 2.0 precedence, the prerelease rule, tag form, the length cap.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compareSemver, highest, isOffer, parseSemver, tagVersion } from "../pkgversion.ts";

test("semver precedence follows the order of the semver 2.0 text", () => {
  const order = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.2.0", "1.10.0", "2.0.0", "99999999999999999999.0.0"];
  for (let a = 0; a < order.length; a++) {
    for (let b = 0; b < order.length; b++) {
      assert.equal(Math.sign(compareSemver(parseSemver(order[a])!, parseSemver(order[b])!)), Math.sign(a - b), `${order[a]} against ${order[b]}`);
    }
  }
  assert.equal(compareSemver(parseSemver("1.0.0+a")!, parseSemver("1.0.0+b")!), 0, "build metadata does not count");
});

test("only semver strings of at most 64 characters parse", () => {
  for (const bad of ["1.2", "1.2.3.4", "01.2.3", "1.2.3-", "1.2.3-01", "v1.2.3", " 1.2.3", "1.2.3\n", "latest", "", null, 3, `1.2.3-${"a".repeat(59)}`]) assert.equal(parseSemver(bad), null, String(bad));
  assert.ok(parseSemver(`1.2.3-${"a".repeat(58)}`), "64 characters");
  assert.ok(parseSemver("1.2.3-x-y.0a+b.01"));
});

test("a tag may carry one leading v", () => {
  assert.equal(tagVersion("v1.2.3"), "1.2.3");
  assert.equal(tagVersion("1.2.3-rc.1"), "1.2.3-rc.1");
  for (const bad of ["vv1.2.3", "release-1.2.3", "v1", "V1.2.3", `v1.2.3-${"a".repeat(58)}`]) assert.equal(tagVersion(bad), null, bad);
});

test("an offer is above the installed version, a prerelease only over an installed prerelease", () => {
  assert.equal(isOffer("1.1.0", "1.0.0"), true);
  assert.equal(isOffer("1.0.0", "1.0.0"), false);
  assert.equal(isOffer("0.9.0", "1.0.0"), false);
  assert.equal(isOffer("2.0.0-rc.1", "1.0.0"), false);
  assert.equal(isOffer("2.0.0-rc.2", "2.0.0-rc.1"), true);
  assert.equal(isOffer("2.0.0", "2.0.0-rc.1"), true);
  assert.equal(isOffer("junk", "1.0.0"), false);
  assert.equal(isOffer("1.1.0", "junk"), false);
});

test("highest passes over garbage", () => {
  assert.equal(highest(["1.0.0", "nope", null, "1.10.0", "1.9.0", "x".repeat(500)]), "1.10.0");
  assert.equal(highest(["nope"]), null);
});
