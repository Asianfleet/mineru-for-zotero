import type { NormalizedBox, CropRect } from "./domain";
import { extractPages, getPageSize, normalizeImagePath } from "./boxNormalizer";
export function overlayIndex(boxes: NormalizedBox[]) {
  const index = new Map<string, CropRect>();
  for (const box of boxes) {
    if (box.imagePath && box.crop)
      index.set(box.imagePath.replace(/^images\//, ""), box.crop);
    for (const [path, rect] of box.extraCrops || []) index.set(path, rect);
  }
  return index;
}
export function prepareOverlay(boxes: NormalizedBox[], raw: unknown) {
  if (!boxes.length || !raw) return boxes;
  const tables = new Map<string, { path: string; html: string }>(),
    pending = buildCropIndex(raw, tables);
  const sizes = new Map(
    extractPages(raw).map((page, i) => [
      Number(
        page.pageNo ??
          (page.page_idx == null ? i + 1 : Number(page.page_idx) + 1),
      ),
      getPageSize(page),
    ]),
  );
  for (const box of boxes) {
    if (box.type === "table" && sizes.has(box.page)) {
      const [w, h] = sizes.get(box.page) ?? [1, 1],
        { x, y, width, height } = box.bbox;
      const table = tables.get(
        box.page +
          ":" +
          [x * w, y * h, (x + width) * w, (y + height) * h]
            .map(Math.round)
            .join(","),
      );
      if (table) {
        box.imagePath ||= table.path;
        box.tableFormats ||= {};
        box.tableFormats.html ||= table.html;
      }
    }
    const key = box.imagePath?.replace(/^images\//, "");
    if (key && pending.get(key)) {
      box.crop = pending.get(key) ?? undefined;
      pending.delete(key);
    }
  }
  const extra = [...pending].filter(
    (pair): pair is [string, CropRect] => !!pair[1],
  );
  if (extra.length) boxes[0].extraCrops = extra;
  return boxes;
}
function buildCropIndex(
  raw: unknown,
  tables: Map<string, { path: string; html: string }>,
) {
  const index = new Map<string, CropRect | null>();
  for (const [i, page] of extractPages(raw).entries()) {
    const [w, h] = getPageSize(page);
    const n = Number(
      page.pageNo ??
        (page.page_idx == null ? i + 1 : Number(page.page_idx) + 1),
    );
    if (!(w > 1 && h > 1 && Number.isSafeInteger(n) && n > 0)) continue;
    function visit(value: unknown) {
      const node = value as Record<string, unknown>;
      if (!node || typeof node !== "object") return;
      const path = normalizeImagePath(
        node.image_path || node.img_path || node.imagePath,
      );
      if (
        path &&
        Array.isArray(node.bbox) &&
        node.bbox.length === 4 &&
        node.bbox.every(Number.isFinite)
      ) {
        if (node.type === "table" && typeof node.html === "string")
          tables.set(n + ":" + node.bbox.join(","), { path, html: node.html });
        const key = path.replace(/^images\//, "");
        const scale = Math.min(3, 6000 / Math.max(w, h));
        const W = Math.round(w * scale),
          H = Math.round(h * scale);
        const [x, y, r, b] = node.bbox.map((v, j) =>
          Math.max(0, Math.min(j % 2 ? H : W, Math.round(v * scale))),
        );
        if (r > x && b > y) {
          const rect: CropRect = [n, W, H, x, y, r - x, b - y];
          if (!index.has(key)) index.set(key, rect);
          else if (String(index.get(key)) !== String(rect))
            index.set(key, null);
        }
      }
      for (const child of Object.values(node))
        if (child && typeof child === "object") visit(child);
    }
    visit(page);
  }
  return index;
}
