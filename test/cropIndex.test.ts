import { assert } from "chai";
import { prepareOverlay, overlayIndex } from "../src/modules/cropIndex";
import { normalizedBoxes } from "./domainFixtures";

describe("compact overlay", function () {
  it("reconstructs page crops without reading the raw layout", function () {
    const boxes = prepareOverlay(
      [{ ...normalizedBoxes[0], imagePath: "images/a.jpg" }],
      {
        pdf_info: [
          {
            page_size: [600, 800],
            page_idx: 3,
            blocks: [{ bbox: [10, 20, 110, 220], image_path: "images/a.jpg" }],
          },
        ],
      },
    );
    assert.deepEqual(
      overlayIndex(JSON.parse(JSON.stringify(boxes))).get("a.jpg"),
      [4, 1800, 2400, 30, 60, 300, 600],
    );
  });
});
