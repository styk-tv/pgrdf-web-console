import test from "node:test";
import assert from "node:assert/strict";

import { parseUiVersionFromGitDescribe } from "./ui-version.ts";

test("parseUiVersionFromGitDescribe maps an exact series tag to patch zero", () => {
  assert.equal(parseUiVersionFromGitDescribe("v0.2-0-g398426f"), "0.2.0");
  assert.equal(parseUiVersionFromGitDescribe("0.2-0-g398426f"), "0.2.0");
});

test("parseUiVersionFromGitDescribe uses commits-since-tag as the patch number", () => {
  assert.equal(parseUiVersionFromGitDescribe("v0.2-1-gbc50964"), "0.2.1");
  assert.equal(parseUiVersionFromGitDescribe("v1.7-14-gdeadbee"), "1.7.14");
});

test("parseUiVersionFromGitDescribe rejects non-series tags and raw shas", () => {
  assert.equal(parseUiVersionFromGitDescribe("v0.2.1-0-gbc50964"), null);
  assert.equal(parseUiVersionFromGitDescribe("bc50964"), null);
});
