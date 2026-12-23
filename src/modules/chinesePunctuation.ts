import type { NormalizedBox } from "./domain";
export function chinesePunctuation(text: string): string {
  if (
    typeof text !== "string" ||
    !/\p{Unified_Ideograph}[,.:;!?()'"](?=\p{Unified_Ideograph})/u.test(text)
  )
    return text;
  const marks: Record<string, string> = {
    ",": "，",
    ".": "。",
    ":": "：",
    ";": "；",
    "!": "！",
    "?": "？",
    "(": "（",
    ")": "）",
  };
  // Consume protected Markdown regions before matching individual marks.
  const tokens =
    /^(?: {0,3})(?:~{3,}|`{3,})[^\n]*\n[\s\S]*?^ {0,3}(?:~{3,}|`{3,})[ \t]*\r?$|`+[^`\n]*`+|\$\$[\s\S]*?\$\$|\$(?:\\.|[^$\\\n])+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|<(?:pre|code|math)\b[^>]*>[\s\S]*?<\/(?:pre|code|math)>|<[^>\n]+>|\]\((?:[^()\n]|\([^()\n]*\))*\)|(?:https?:\/\/|www\.)[^\s<>]+|(?<=\p{Unified_Ideograph})[,.:;!?()'"](?=\p{Unified_Ideograph})/gimu;
  let double = false,
    single = false;
  return text.replace(tokens, (token) => {
    if (token.length !== 1) return token;
    if (token === '"') {
      double = !double;
      return double ? "“" : "”";
    }
    if (token === "'") {
      single = !single;
      return single ? "‘" : "’";
    }
    return marks[token] ?? token;
  });
}
export function chineseBoxes(boxes: NormalizedBox[]) {
  return boxes.map((box) => {
    if (box.formula || /formula|equation|code|algorithm|math/i.test(box.type))
      return box;
    const markdown = chinesePunctuation(box.markdown);
    return markdown === box.markdown ? box : { ...box, markdown };
  });
}
