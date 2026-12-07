import assert from "node:assert/strict";
import { parseStatusV2 } from "../server/gitStatus.js";

assert.deepEqual(
  parseStatusV2(
    [
      "# branch.oid 1234",
      "# branch.head main",
      "# branch.upstream origin/main",
      "# branch.ab +2 -1",
      "1 .M N... 100644 100644 100644 aaa bbb src/a.ts",
      "? notes.txt",
      "",
    ].join("\r\n")
  ),
  { branch: "main", changes: 2, ahead: 2, behind: 1 }
);
console.log("PASS: branch, changes, ahead/behind");

assert.deepEqual(parseStatusV2("# branch.oid (initial)\n# branch.head main\n"), {
  branch: "main",
  changes: 0,
  ahead: null,
  behind: null,
});
console.log("PASS: new repo with no upstream");

assert.equal(parseStatusV2("# branch.head (detached)\n").branch, null);
console.log("PASS: detached head has no branch");
