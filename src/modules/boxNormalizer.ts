import type { MinerUBoxType, NormalizedBox } from "./domain";

interface RawPage {
  pageNo?: number;
  page_idx?: number;
  page_size?: number[];
  page_width?: number;
  page_height?: number;
  width?: number;
  height?: number;
  blocks?: RawBlock[];
  para_blocks?: RawBlock[];
  layout_dets?: RawBlock[];
  discarded_blocks?: RawBlock[];
}

interface RawBlock {
  type?: string;
  block_type?: string;
  category_type?: string;
  bbox?: number[];
  poly?: number[];
  markdown?: string;
  text?: string;
  content?: string;
  html?: string;
  latex?: string;
  formula?: string;
  image_path?: string;
  blocks?: RawBlock[];
  lines?: Array<{ spans?: RawSpan[] }>;
}

interface RawSpan {
  type?: string;
  content?: string;
  text?: string;
  markdown?: string;
  html?: string;
  latex?: string;
  tsv?: string;
  table_body?: string;
  image_path?: string;
}

export function normalizeMinerUBoxes(result: unknown): NormalizedBox[] {
  const pages = extractPages(result);
  const boxes: NormalizedBox[] = [];

  for (const page of pages) {
    const [width, height] = getPageSize(page);
    const pageNumber = getPageNumber(page);

    for (const block of getPageBlocks(page)) {
      const bbox = getBlockBbox(block);
      if (!bbox) {
        continue;
      }

      const [x1, y1, x2, y2] = bbox;
      const type = normalizeType(
        block.type ?? block.block_type ?? block.category_type,
      );
      const markdown = getBlockMarkdown(block);
      const imagePath = getBlockImagePath(block);
      const tableFormats = isTableType(type)
        ? getBlockTableFormats(block, markdown)
        : undefined;
      const box: NormalizedBox = {
        rawIndex: boxes.length,
        page: pageNumber,
        type,
        bbox: {
          x: clamp01(x1 / width),
          y: clamp01(y1 / height),
          width: clamp01((x2 - x1) / width),
          height: clamp01((y2 - y1) / height),
        },
        markdown,
        formula: isFormulaType(type) ? getBlockFormula(block, markdown) : null,
      };
      if (imagePath) {
        box.imagePath = imagePath;
      }
      if (tableFormats) {
        box.tableFormats = tableFormats;
      }
      boxes.push(box);
    }
  }

  return boxes;
}

export function extractPages(result: unknown): RawPage[] {
  const value = result as { pages?: RawPage[]; pdf_info?: RawPage[] };
  return value.pages ?? value.pdf_info ?? [];
}

export function getPageSize(page: RawPage): [number, number] {
  const width = Number(
    page.width ?? page.page_width ?? page.page_size?.[0] ?? 1,
  );
  const height = Number(
    page.height ?? page.page_height ?? page.page_size?.[1] ?? 1,
  );
  return [positiveOrOne(width), positiveOrOne(height)];
}

function getPageNumber(page: RawPage): number {
  if (Number.isFinite(Number(page.pageNo))) {
    return Number(page.pageNo);
  }
  if (Number.isFinite(Number(page.page_idx))) {
    return Number(page.page_idx) + 1;
  }
  return 1;
}

function getPageBlocks(page: RawPage): RawBlock[] {
  const blocks = [
    ...(Array.isArray(page.blocks) ? page.blocks : []),
    ...(Array.isArray(page.para_blocks) ? page.para_blocks : []),
    ...(Array.isArray(page.layout_dets) ? page.layout_dets : []),
    ...(Array.isArray(page.discarded_blocks) ? page.discarded_blocks : []),
  ];
  return blocks.flatMap(flattenBlock);
}

function flattenBlock(block: RawBlock): RawBlock[] {
  if (!Array.isArray(block.blocks) || block.blocks.length === 0) {
    return [block];
  }
  const children = block.blocks.flatMap(flattenBlock);
  if (shouldDropStructuralParentBlock(block, children)) {
    return children;
  }
  return [block, ...children];
}

function shouldDropStructuralParentBlock(
  block: RawBlock,
  children: RawBlock[],
): boolean {
  const type = normalizeType(
    block.type ?? block.block_type ?? block.category_type,
  );
  return (
    type === "list" &&
    children.some((child) => {
      const childType = normalizeType(
        child.type ?? child.block_type ?? child.category_type,
      );
      return isReferenceType(childType);
    })
  );
}

function getBlockBbox(
  block: RawBlock,
): [number, number, number, number] | null {
  if (Array.isArray(block.bbox) && block.bbox.length >= 4) {
    const [x1, y1, x2, y2] = block.bbox.map(Number);
    return normalizeBbox(x1, y1, x2, y2);
  }

  if (Array.isArray(block.poly) && block.poly.length >= 4) {
    const xs = block.poly.filter((_, index) => index % 2 === 0).map(Number);
    const ys = block.poly.filter((_, index) => index % 2 === 1).map(Number);
    return normalizeBbox(
      Math.min(...xs),
      Math.min(...ys),
      Math.max(...xs),
      Math.max(...ys),
    );
  }

  return null;
}

function normalizeBbox(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): [number, number, number, number] | null {
  if (![x1, y1, x2, y2].every(Number.isFinite)) {
    return null;
  }
  return [
    Math.min(x1, x2),
    Math.min(y1, y2),
    Math.max(x1, x2),
    Math.max(y1, y2),
  ];
}

function getBlockMarkdown(block: RawBlock): string {
  return String(
    block.markdown ??
      block.text ??
      block.content ??
      block.html ??
      block.latex ??
      getLinesText(block) ??
      "",
  );
}

function getBlockFormula(block: RawBlock, markdown: string): string | null {
  const value =
    block.formula ?? block.latex ?? getLinesText(block, "visual") ?? markdown;
  const formula = String(value ?? "").trim();
  return formula ? formula : null;
}

function getBlockTableFormats(
  block: RawBlock,
  markdown: string,
): NonNullable<NormalizedBox["tableFormats"]> | undefined {
  const formats = {
    latex: normalizeFormatText(block.latex),
    markdown: normalizeFormatText(block.markdown ?? markdown),
    html: normalizeFormatText(block.html ?? readRawField(block, "table_body")),
    tsv: normalizeFormatText(readRawField(block, "tsv")),
  };

  for (const line of block.lines ?? []) {
    for (const span of line.spans ?? []) {
      formats.latex ??= normalizeFormatText(span.latex);
      formats.markdown ??= normalizeFormatText(span.markdown);
      formats.html ??= normalizeFormatText(span.html ?? span.table_body);
      formats.tsv ??= normalizeFormatText(span.tsv);
    }
  }

  for (const child of block.blocks ?? []) {
    const childType = normalizeType(
      child.type ?? child.block_type ?? child.category_type,
    );
    if (!isTableType(childType)) {
      continue;
    }
    const childMarkdown = getBlockMarkdown(child);
    const childFormats = getBlockTableFormats(child, childMarkdown);
    formats.latex ??= childFormats?.latex;
    formats.markdown ??= childFormats?.markdown;
    formats.html ??= childFormats?.html;
    formats.tsv ??= childFormats?.tsv;
  }
  return compactTableFormats(formats);
}

function compactTableFormats(
  formats: NonNullable<NormalizedBox["tableFormats"]>,
): NonNullable<NormalizedBox["tableFormats"]> | undefined {
  const compacted: NonNullable<NormalizedBox["tableFormats"]> = {};
  for (const format of ["latex", "markdown", "html", "tsv"] as const) {
    if (formats[format]) {
      compacted[format] = formats[format];
    }
  }
  return Object.values(compacted).some(Boolean) ? compacted : undefined;
}

function readRawField(block: RawBlock, key: string): unknown {
  return (block as Record<string, unknown>)[key];
}

function normalizeFormatText(value: unknown): string | undefined {
  const text = String(value ?? "").trim();
  return text || undefined;
}

function getBlockImagePath(block: RawBlock): string | null {
  const direct = normalizeImagePath(block.image_path);
  if (direct) {
    return direct;
  }

  for (const line of block.lines ?? []) {
    for (const span of line.spans ?? []) {
      const spanPath = normalizeImagePath(span.image_path);
      if (spanPath) {
        return spanPath;
      }
    }
  }

  for (const child of block.blocks ?? []) {
    const childPath = getBlockImagePath(child);
    if (childPath) {
      return childPath;
    }
  }
  return null;
}

export function normalizeImagePath(path: unknown): string | null {
  const value = String(path ?? "")
    .trim()
    .replace(/\\/g, "/");
  if (
    !value ||
    value.startsWith("/") ||
    /^[a-z]:/i.test(value) ||
    value.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    return null;
  }
  return value;
}

function getLinesText(
  block: RawBlock,
  mode: "paragraph" | "visual" = "paragraph",
): string | null {
  if (!Array.isArray(block.lines)) {
    return null;
  }

  const lineTexts = block.lines
    .map((line) => getLineText(line.spans, mode))
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const text =
    mode === "visual" ? lineTexts.join("\n") : joinParagraphLines(lineTexts);

  return text || null;
}

function getLineText(
  spans: RawSpan[] | undefined,
  mode: "paragraph" | "visual",
): string {
  const values = Array.isArray(spans) ? spans : [];
  if (mode === "visual") {
    return values.map((span) => span.content ?? span.text ?? "").join("");
  }

  return values.reduce((text, span) => {
    const value = formatParagraphSpan(span);
    if (!value) {
      return text;
    }
    if (!text) {
      return value;
    }
    return shouldSeparateSpans(text, value, span)
      ? `${text} ${value}`
      : text + value;
  }, "");
}

function formatParagraphSpan(span: RawSpan): string {
  const value = String(span.content ?? span.text ?? "").trim();
  if (!value) {
    return "";
  }
  return isInlineEquationType(span.type) ? `$${value}$` : value;
}

function shouldSeparateSpans(
  text: string,
  value: string,
  span: RawSpan,
): boolean {
  return isInlineEquationType(span.type) || text.endsWith("$");
}

function isInlineEquationType(type: unknown): boolean {
  return ["inline_equation", "equation_inline"].includes(
    String(type ?? "")
      .trim()
      .toLowerCase(),
  );
}

function joinParagraphLines(lines: string[]): string {
  return lines.reduce((text, line) => {
    if (!text) {
      return line;
    }

    if (isSoftHyphenBreak(text, line)) {
      return `${text.slice(0, -1)}${line}`;
    }

    return `${text} ${line}`;
  }, "");
}

function isSoftHyphenBreak(text: string, nextLine: string): boolean {
  if (!text.endsWith("-") || !/^[a-z]/.test(nextLine)) {
    return false;
  }

  const previousToken = text.slice(0, -1).split(/\s+/).pop() ?? "";
  return !previousToken.includes("-");
}

function normalizeType(type: unknown): MinerUBoxType {
  const value = String(type ?? "")
    .trim()
    .toLowerCase();
  if (["table_body"].includes(value)) {
    return "table";
  }
  if (["ref_text"].includes(value)) {
    return "reference";
  }
  return value || "unknown";
}

function isReferenceType(type: string): boolean {
  return ["reference", "citation", "bibliography"].includes(type);
}

function isFormulaType(type: string): boolean {
  return [
    "formula",
    "interline_equation",
    "equation_interline",
    "inline_equation",
    "equation_inline",
    "equation",
  ].includes(type);
}

function isTableType(type: string): boolean {
  return ["table", "table_body"].includes(type);
}

function positiveOrOne(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 1;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}
