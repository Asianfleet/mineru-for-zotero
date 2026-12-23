import { assert } from "chai";
import { partPages } from "../src/modules/split";

describe("PDF parts", function () {
  it("reorders local pages and remaps page numbers after the first part", function () {
    const pages = partPages(
      {
        kind: "precise",
        markdown: "",
        rawResult: { pdf_info: [{ page_idx: 1 }, { page_idx: 0 }] },
      },
      201,
      202,
    );
    assert.deepEqual(
      pages.map((page) => page.page_idx),
      [200, 201],
    );
  });

  it("rejects incomplete or duplicate page layouts", function () {
    for (const indexes of [[0], [1, 1]]) {
      assert.throws(() =>
        partPages(
          {
            kind: "precise",
            markdown: "",
            rawResult: { pdf_info: indexes.map((page_idx) => ({ page_idx })) },
          },
          201,
          202,
        ),
      );
    }
  });
});
