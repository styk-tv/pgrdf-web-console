import { test } from "node:test";
import assert from "node:assert/strict";
import { csvField, toCsv } from "../src/graph/export.js";

test("CSV quotes what needs quoting and nothing else", () => {
  assert.equal(csvField("plain"), "plain");
  assert.equal(csvField("a,b"), '"a,b"');
  assert.equal(csvField('say "hi"'), '"say ""hi"""');
  assert.equal(csvField("two\nlines"), '"two\nlines"');
  assert.equal(csvField(null), "");
  assert.equal(csvField(42), "42");
});

test("a field a spreadsheet would run as a formula is defused; numbers are not", () => {
  assert.equal(csvField("=HYPERLINK(1)"), "'=HYPERLINK(1)");
  assert.equal(csvField("@SUM(A1)"), "'@SUM(A1)");
  assert.equal(csvField("+cmd"), "'+cmd");
  assert.equal(csvField("-5"), "-5");
  assert.equal(csvField("+1.5e3"), "+1.5e3");
  assert.equal(csvField("-x,y"), `"'-x,y"`);
});

test("rows become a header line and one line each, CRLF", () => {
  const csv = toCsv([{ v: "s", label: "s" }, { v: "o", label: "o" }], [["urn:a", "1"], ["urn:b", "x,y"]]);
  assert.equal(csv, 's,o\r\nurn:a,1\r\nurn:b,"x,y"\r\n');
});
