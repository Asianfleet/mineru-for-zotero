import { assert } from "chai";
import { zipNames } from "../src/modules/mineruClient/zip";

describe("ZIP entry enumeration", function () {
  it("supports iterable and legacy enumerators", function () {
    const names = ["full.md", "layout.json"];
    assert.deepEqual([...zipNames(names.values())], names);
    let i = 0;
    assert.deepEqual(
      [
        ...zipNames({
          hasMore: () => i < names.length,
          getNext: () => names[i++],
        }),
      ],
      names,
    );
  });
});
