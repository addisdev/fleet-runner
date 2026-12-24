// node --test scripts/
import assert from "node:assert/strict";
import { test } from "node:test";
import { check } from "./check-private.mjs";

const found = (text) => check([{ path: "f", text }]).length;

// Put together here, so this file does not hold what it tests for.
const BAD = {
  email: ["someone", "gmail.com"].join("@"),
  phone: ["a1b2c3d4", "e5f60718"].join(""),
  longPhone: ["a1b2c3d4", "e5f607", "1829"].join(""),
  roku: ["X0", "12AB34CD56"].join(""),
  machine: ["someones", "macbook.tail1234.ts.net"].join("-"),
  spoken: ["Someone's", "iPhone"].join(" "),
};

test("each shape is found, wherever it stands in a line", () => {
  for (const [name, bad] of Object.entries(BAD)) {
    for (const line of [bad, `adb -s ${bad} shell`, `"id": "${bad}",`, `(${bad})`]) assert.equal(found(line), 1, `${name}: ${line}`);
  }
  assert.equal(found(`roku-${BAD.roku}`), 1);
});

test("the made-up values are fine", () => {
  for (const ok of ["showcase@example.com", "you@mail.example", "user@spare-mac.local", "git@github.com:a/b.git", "actions/checkout@v7",
    "128x128@2x.png", "0123456789abcdef01", "0123456789abcdef", "roku-X00000000001", "spare-macbook", "1234567890123456"]) {
    assert.equal(found(ok), 0, ok);
  }
});

test("it says where, and does not repeat what it found", () => {
  const [p] = check([{ path: "docs/x.md", text: `one\n${BAD.email}` }]);
  assert.match(p, /^docs\/x\.md:2: an email address/);
  assert.ok(!p.includes(BAD.email));
});

test("a sha256 or a commit is not a serial", () => {
  assert.equal(found("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"), 0);
  assert.equal(found("403e41f0a1b2c3d4e5f60718293a4b5c6d7e8f90"), 0);
});
