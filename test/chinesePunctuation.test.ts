import { assert } from "chai";
import { chinesePunctuation as p } from "../src/modules/chinesePunctuation";

describe("Chinese punctuation", function () {
  it("converts marks only between Han characters and skips Markdown syntax", function () {
    assert.equal(
      p('甲,乙.丙:丁;戊!己?庚(辛)壬"词"语'),
      "甲，乙。丙：丁；戊！己？庚（辛）壬“词”语",
    );
    for (const t of [
      "甲, 乙 甲 ,乙 甲,A B,乙 3.14 好!",
      "`甲,乙`",
      "$甲,乙$",
      "$$甲.乙$$",
      "[链接](https://a/甲,乙)",
      "```js\n甲,乙\n```",
      "\\(甲,乙\\)",
      "<code>甲,乙</code>",
    ])
      assert.equal(p(t + "\n甲,乙"), t + "\n甲，乙");
  });
});
