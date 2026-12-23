import { getPref } from "../utils/prefs";
import { prepareOverlay, overlayIndex } from "./cropIndex";
import type { CropRect } from "./domain";
import type {
  AttachmentRef,
  LiteParseManifest,
  MinerUImageFile,
  MinerUImageReadResult,
  NormalizedBox,
  ParseManifest,
} from "./domain";
import { normalizeMinerUBoxes } from "./boxNormalizer";

type AttachmentKeyRef = Pick<AttachmentRef, "libraryID" | "key">;

export interface StorageAdapter {
  getAttachmentDir(ref: AttachmentKeyRef): string;
  hasReadyResult(ref: AttachmentKeyRef): Promise<boolean>;
  hasLiteResult(ref: AttachmentKeyRef): Promise<boolean>;
  readParseStatus(
    ref: AttachmentKeyRef,
    options?: { strict?: boolean },
  ): Promise<{
    preciseReady: boolean;
    liteReady: boolean;
  }>;
  listParseStatuses(): Promise<
    Map<string, { preciseReady: boolean; liteReady: boolean }>
  >;
  readManifest(ref: AttachmentKeyRef): Promise<ParseManifest>;
  readMarkdown(ref: AttachmentKeyRef): Promise<string>;
  readPreferredMarkdown(ref: AttachmentKeyRef): Promise<string>;
  readBoxes(ref: AttachmentKeyRef): Promise<NormalizedBox[]>;
  readImageDataURL(
    ref: AttachmentKeyRef,
    imageMarkdownPath: string,
  ): Promise<string | null>;
  readImage(
    ref: AttachmentKeyRef,
    imageMarkdownPath: string,
  ): Promise<MinerUImageReadResult | null>;
  writeResult(input: {
    attachment: AttachmentRef;
    mineruTaskID: string;
    rawResult: unknown;
    markdown: string;
    boxes: NormalizedBox[];
    images?: MinerUImageFile[];
  }): Promise<void>;
  writeFailedResult(input: {
    attachment: AttachmentRef;
    mineruTaskID: string;
    rawResult: unknown;
    markdown: string;
    error: string;
  }): Promise<void>;
  writeLiteResult(input: {
    attachment: AttachmentRef;
    mineruTaskID: string;
    source: "online" | "local";
    markdown: string;
  }): Promise<void>;
  countReadyResults(): Promise<number>;
  openDataFolder(): Promise<void>;
}

const ATTACHMENTS_DIR = "attachments";
const MANIFEST_FILE = "manifest.json";
const RAW_RESULT_FILE = "mineru-result.json";
const CONTENT_FILE = "content.md";
const LITE_CONTENT_FILE = "lite-content.md";
const LITE_MANIFEST_FILE = "lite-manifest.json";
const BOXES_FILE = "boxes.normalized.json";
const IMAGES_DIR = "images";

export function createStorage(rootDir: string): StorageAdapter {
  const root = normalizePath(rootDir);
  const fsRoot = resolveFsRoot(root);

  return {
    getAttachmentDir(ref) {
      return getAttachmentDir(root, ref);
    },

    async hasReadyResult(ref) {
      return hasReadyPreciseResult(fsRoot, ref);
    },

    async hasLiteResult(ref) {
      return hasReadyLiteResult(fsRoot, ref);
    },

    async readParseStatus(ref, options) {
      return readParseStatusFromDir(fsRoot, ref, options?.strict);
    },

    async listParseStatuses() {
      const attachmentsDir = joinPath(fsRoot, ATTACHMENTS_DIR);
      const statuses = new Map<
        string,
        { preciseReady: boolean; liteReady: boolean }
      >();
      if (!(await exists(attachmentsDir))) {
        return statuses;
      }

      const children = await readDir(attachmentsDir);
      for (const child of children) {
        if (isTransientResultDir(child)) {
          continue;
        }
        if (!isAttachmentResultDirName(child)) {
          continue;
        }
        const status = await readParseStatusFromAttachmentDir(
          joinPath(attachmentsDir, child),
        );
        if (status.preciseReady || status.liteReady) {
          statuses.set(child, status);
        }
      }
      return statuses;
    },

    async readManifest(ref) {
      return readManifestFile(getAttachmentDir(fsRoot, ref));
    },

    async readMarkdown(ref) {
      return readReadyMarkdown(fsRoot, ref);
    },

    async readPreferredMarkdown(ref) {
      if (await hasReadyPreciseResult(fsRoot, ref)) {
        return await readReadyMarkdown(fsRoot, ref);
      }
      return await readReadyLiteMarkdown(fsRoot, ref);
    },

    async readBoxes(ref) {
      const dir = getAttachmentDir(fsRoot, ref);
      const manifest = await readManifestFile(dir);
      if (manifest.status !== "ready") {
        throw new Error(`MinerU result is not ready: ${manifest.status}`);
      }
      const boxes = await readJson(joinPath(dir, BOXES_FILE));
      if (!Array.isArray(boxes)) {
        throw new Error("boxes.normalized.json is not an array");
      }
      if (manifest.compact) return boxes as NormalizedBox[];
      return refreshStaleBoxes(dir, boxes as NormalizedBox[]);
    },

    async readImageDataURL(ref, imageMarkdownPath) {
      return (
        (
          await readImageFromDir(
            getAttachmentDir(fsRoot, ref),
            imageMarkdownPath,
            ref,
          )
        )?.dataURL ?? null
      );
    },
    async readImage(ref, imageMarkdownPath) {
      return readImageFromDir(
        getAttachmentDir(fsRoot, ref),
        imageMarkdownPath,
        ref,
      );
    },
    async writeResult(input) {
      const manifest: ParseManifest = {
        attachmentID: input.attachment.id,
        attachmentKey: input.attachment.key,
        libraryID: input.attachment.libraryID,
        fileName: input.attachment.fileName,
        pdfMtime: input.attachment.mtime,
        parsedAt: new Date().toISOString(),
        mineruTaskID: input.mineruTaskID,
        resultVersion: 1,
        status: "ready",
      };

      await writeAttachmentResultDir(fsRoot, input.attachment, {
        manifest,
        rawResult: input.rawResult,
        markdown: input.markdown,
        boxes: input.boxes,
        images: input.images,
        validate: validateReadyDir,
      });
    },

    async writeFailedResult(input) {
      const manifest: ParseManifest = {
        attachmentID: input.attachment.id,
        attachmentKey: input.attachment.key,
        libraryID: input.attachment.libraryID,
        fileName: input.attachment.fileName,
        pdfMtime: input.attachment.mtime,
        parsedAt: new Date().toISOString(),
        mineruTaskID: input.mineruTaskID,
        resultVersion: 1,
        status: "failed",
        error: input.error,
      };

      await writeAttachmentResultDir(fsRoot, input.attachment, {
        manifest,
        rawResult: input.rawResult,
        markdown: input.markdown,
        boxes: [],
      });
    },

    async writeLiteResult(input) {
      if (!input.markdown.trim()) {
        throw new Error("MinerU lite markdown is empty");
      }
      const dir = getAttachmentDir(fsRoot, input.attachment);
      const manifest: LiteParseManifest = {
        attachmentID: input.attachment.id,
        attachmentKey: input.attachment.key,
        libraryID: input.attachment.libraryID,
        fileName: input.attachment.fileName,
        pdfMtime: input.attachment.mtime,
        parsedAt: new Date().toISOString(),
        mineruTaskID: input.mineruTaskID,
        resultVersion: 1,
        source: input.source,
        mode: "lite",
        status: "ready",
      };
      await writeText(joinPath(dir, LITE_CONTENT_FILE), input.markdown);
      await writeJson(joinPath(dir, LITE_MANIFEST_FILE), manifest);
    },

    async countReadyResults() {
      const attachmentsDir = joinPath(fsRoot, ATTACHMENTS_DIR);
      if (!(await exists(attachmentsDir))) {
        return 0;
      }

      const children = await readDir(attachmentsDir);
      let count = 0;
      for (const child of children) {
        if (isTransientResultDir(child)) {
          continue;
        }
        try {
          const manifest = await readManifestFile(
            joinPath(attachmentsDir, child),
          );
          if (manifest.status === "ready") {
            count += 1;
          }
        } catch {
          // 忽略损坏或非结果目录。
        }
      }
      return count;
    },

    async openDataFolder() {
      await makeDir(fsRoot);
      await openFolder(fsRoot);
    },
  };
}

async function writeAttachmentResultDir(
  root: string,
  attachment: AttachmentRef,
  input: {
    manifest: ParseManifest;
    rawResult: unknown;
    markdown: string;
    boxes: NormalizedBox[];
    images?: MinerUImageFile[];
    validate?: (dir: string) => Promise<void>;
  },
): Promise<void> {
  const targetDir = getAttachmentDir(root, attachment);
  const stamp = makeStamp();
  const tempDir = `${targetDir}.tmp-${stamp}`;
  const backupDir = `${targetDir}.bak-${stamp}`;

  try {
    await removePath(tempDir);
    await makeDir(tempDir);
    const compact =
      input.manifest.status === "ready" && getPref("compactResults");
    if (compact) input.manifest.compact = true;
    await writeJson(joinPath(tempDir, MANIFEST_FILE), input.manifest);
    if (!compact)
      await writeJson(joinPath(tempDir, RAW_RESULT_FILE), input.rawResult);
    await writeText(joinPath(tempDir, CONTENT_FILE), input.markdown);
    if (compact)
      await writeText(
        joinPath(tempDir, BOXES_FILE),
        JSON.stringify(
          prepareOverlay(
            input.boxes.map((box) => ({
              ...box,
              tableFormats: { ...box.tableFormats },
            })),
            input.rawResult,
          ),
        ),
      );
    else await writeJson(joinPath(tempDir, BOXES_FILE), input.boxes);
    if (!compact)
      await writeImages(joinPath(tempDir, IMAGES_DIR), input.images ?? []);
    await input.validate?.(tempDir);
    await preserveLiteFiles(targetDir, tempDir);
  } catch (error) {
    await removePath(tempDir);
    throw error;
  }

  const targetExists = await exists(targetDir);
  if (targetExists) {
    await removePath(backupDir);
    await movePath(targetDir, backupDir);
  }

  try {
    await movePath(tempDir, targetDir);
  } catch (error) {
    if (targetExists && (await exists(backupDir))) {
      await movePath(backupDir, targetDir);
    }
    await removePath(tempDir);
    throw error;
  }

  await removeBackupDir(backupDir);
}

function isTransientResultDir(name: string): boolean {
  return name.includes(".tmp-") || name.includes(".bak-");
}

async function readReadyMarkdown(
  root: string,
  ref: AttachmentKeyRef,
): Promise<string> {
  const dir = getAttachmentDir(root, ref);
  const manifest = await readManifestFile(dir);
  if (manifest.status !== "ready") {
    throw new Error(`MinerU result is not ready: ${manifest.status}`);
  }
  return readText(joinPath(dir, CONTENT_FILE));
}

async function hasReadyPreciseResult(
  root: string,
  ref: AttachmentKeyRef,
): Promise<boolean> {
  return hasReadyPreciseResultInDir(getAttachmentDir(root, ref));
}

async function hasReadyLiteResult(
  root: string,
  ref: AttachmentKeyRef,
): Promise<boolean> {
  try {
    await readReadyLiteMarkdown(root, ref);
    return true;
  } catch {
    return false;
  }
}

async function readParseStatusFromDir(
  root: string,
  ref: AttachmentKeyRef,
  strict = false,
): Promise<{ preciseReady: boolean; liteReady: boolean }> {
  return readParseStatusFromAttachmentDir(getAttachmentDir(root, ref), strict);
}

async function readParseStatusFromAttachmentDir(
  dir: string,
  strict = false,
): Promise<{ preciseReady: boolean; liteReady: boolean }> {
  return {
    preciseReady: await hasReadyPreciseResultInDir(dir, strict),
    liteReady: await hasReadyLiteResultInDir(dir, strict),
  };
}

async function hasReadyPreciseResultInDir(
  dir: string,
  strict = false,
): Promise<boolean> {
  // 严格查询只将不存在的 manifest 视为未解析，其他读取错误交给调用方。
  if (strict && !(await exists(joinPath(dir, MANIFEST_FILE)))) return false;
  try {
    const manifest = await readManifestFile(dir);
    return manifest.status === "ready";
  } catch (error) {
    if (strict) throw error;
    return false;
  }
}

async function hasReadyLiteResultInDir(
  dir: string,
  strict = false,
): Promise<boolean> {
  if (strict && !(await exists(joinPath(dir, LITE_MANIFEST_FILE))))
    return false;
  try {
    const manifest = (await readJson(
      joinPath(dir, LITE_MANIFEST_FILE),
    )) as Partial<LiteParseManifest>;
    if (manifest.status !== "ready" || manifest.mode !== "lite") {
      return false;
    }
    const markdown = await readText(joinPath(dir, LITE_CONTENT_FILE));
    return Boolean(markdown.trim());
  } catch (error) {
    if (strict) throw error;
    return false;
  }
}

async function readReadyLiteMarkdown(
  root: string,
  ref: AttachmentKeyRef,
): Promise<string> {
  const dir = getAttachmentDir(root, ref);
  if (!(await hasReadyLiteResultInDir(dir))) {
    throw new Error("MinerU lite result is not ready");
  }
  return readText(joinPath(dir, LITE_CONTENT_FILE));
}

let lastCropIndex:
  | { stamp: string; index: Promise<Map<string, CropRect>> }
  | undefined;
async function renderCrop(pdf: string, rect: CropRect) {
  const [page, w, h, x, y, width, height] = rect.map(String);
  const tmp = Zotero.File.pathToFile(PathUtils.tempDir);
  tmp.append("mineru-crop");
  tmp.createUnique(1, 0o700);
  try {
    const out = tmp.clone();
    out.append("region");
    const bin = [
      "/opt/homebrew/bin/pdftoppm",
      "/usr/local/bin/pdftoppm",
      "/usr/bin/pdftoppm",
    ];
    const path = (
      await Promise.all(bin.map(async (p) => ((await exists(p)) ? p : null)))
    ).find(Boolean);
    if (!path) throw Error("pdftoppm unavailable");
    await Zotero.Utilities.Internal.exec(path, [
      "-cropbox",
      "-f",
      page,
      "-l",
      page,
      "-singlefile",
      "-scale-to-x",
      w,
      "-scale-to-y",
      h,
      "-x",
      x,
      "-y",
      y,
      "-W",
      width,
      "-H",
      height,
      "-png",
      pdf,
      out.path,
    ]);
    return await readBytes(out.path + ".png");
  } finally {
    tmp.remove(true);
  }
}
async function cropFromSource(dir: string, key: string, ref: AttachmentKeyRef) {
  const manifest = await readManifestFile(dir);
  if (
    !manifest.compact ||
    manifest.status !== "ready" ||
    manifest.attachmentKey !== ref.key ||
    manifest.libraryID !== ref.libraryID
  )
    return null;
  const item = await Zotero.Items.getByLibraryAndKeyAsync(
    ref.libraryID,
    ref.key,
  );
  if (
    !item ||
    !item.isPDFAttachment() ||
    !manifest.pdfMtime ||
    Math.abs(
      ((await item.attachmentModificationTime) ?? 0) - manifest.pdfMtime,
    ) > 1
  )
    return null;
  const file = await item.getFilePathAsync();
  if (!file) return null;
  const stamp = dir + "|" + manifest.parsedAt;
  if (lastCropIndex?.stamp !== stamp) {
    lastCropIndex = {
      stamp,
      index: readJson(joinPath(dir, BOXES_FILE)).then((boxes) =>
        overlayIndex(boxes as NormalizedBox[]),
      ),
    };
  }
  const rect = (await lastCropIndex.index).get(key);
  if (
    !rect ||
    rect.length !== 7 ||
    !rect.every((v) => Number.isSafeInteger(v) && v >= 0) ||
    rect[0] < 1 ||
    rect[1] > 6000 ||
    rect[2] > 6000 ||
    !rect[5] ||
    !rect[6]
  )
    return null;
  const bytes = await renderCrop(toNativePath(file), rect);
  return {
    path: "images/" + key,
    mime: "image/png",
    bytes,
    dataURL: "data:image/png;base64," + bytesToBase64(bytes),
  };
}
async function readImageFromDir(
  dir: string,
  imageMarkdownPath: string,
  ref: AttachmentKeyRef,
): Promise<MinerUImageReadResult | null> {
  const relativePath = normalizeMinerUImageMarkdownPath(imageMarkdownPath);
  if (!relativePath) {
    return null;
  }
  const imagePath = joinPath(dir, IMAGES_DIR, relativePath);
  if (!(await exists(imagePath))) {
    try {
      return await cropFromSource(dir, relativePath, ref);
    } catch (error) {
      lastCropIndex = undefined;
      Zotero.logError(error instanceof Error ? error : Error(String(error)));
      return null;
    }
  }
  const bytes = await readBytes(imagePath);
  const mime = getImageMimeType(relativePath);
  return {
    path: `${IMAGES_DIR}/${relativePath}`,
    mime,
    bytes,
    dataURL: `data:${mime};base64,${bytesToBase64(bytes)}`,
  };
}

function getAttachmentDir(root: string, ref: AttachmentKeyRef): string {
  return joinPath(root, ATTACHMENTS_DIR, `${ref.libraryID}-${ref.key}`);
}

function isAttachmentResultDirName(name: string): boolean {
  return /^\d+-[A-Z0-9]+$/.test(name);
}

async function preserveLiteFiles(
  sourceDir: string,
  targetDir: string,
): Promise<void> {
  const contentPath = joinPath(sourceDir, LITE_CONTENT_FILE);
  const manifestPath = joinPath(sourceDir, LITE_MANIFEST_FILE);
  if (!(await exists(contentPath)) || !(await exists(manifestPath))) {
    return;
  }
  JSON.parse(await readText(manifestPath));
  for (const fileName of [LITE_CONTENT_FILE, LITE_MANIFEST_FILE]) {
    await writeText(
      joinPath(targetDir, fileName),
      await readText(joinPath(sourceDir, fileName)),
    );
  }
}

async function validateReadyDir(dir: string): Promise<void> {
  const manifest = await readManifestFile(dir);
  const boxes = await readJson(joinPath(dir, BOXES_FILE));

  if (manifest.status !== "ready") {
    throw new Error("manifest status is not ready");
  }
  if (!Array.isArray(boxes)) {
    throw new Error("boxes.normalized.json is not an array");
  }
}

async function refreshStaleBoxes(
  dir: string,
  boxes: NormalizedBox[],
): Promise<NormalizedBox[]> {
  let rawResult: unknown;
  try {
    rawResult = await readJson(joinPath(dir, RAW_RESULT_FILE));
  } catch {
    return boxes;
  }

  const refreshed = normalizeMinerUBoxes(rawResult);
  if (refreshed.length === 0) {
    return boxes;
  }

  if (JSON.stringify(boxes) === JSON.stringify(refreshed)) {
    return boxes;
  }

  await writeJson(joinPath(dir, BOXES_FILE), refreshed);
  return refreshed;
}

async function removeBackupDir(path: string): Promise<void> {
  try {
    await removePath(path);
  } catch (error) {
    ztoolkit.log("failed to clean storage backup", path, error);
  }
}

async function readManifestFile(dir: string): Promise<ParseManifest> {
  return (await readJson(joinPath(dir, MANIFEST_FILE))) as ParseManifest;
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readText(path));
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeText(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function readText(path: string): Promise<string> {
  if (hasIOUtils()) {
    return IOUtils.readUTF8(toNativePath(path));
  }
  const value = await OS.File.read(toNativePath(path), { encoding: "utf-8" });
  return typeof value === "string"
    ? value
    : new TextDecoder().decode(value as BufferSource);
}

async function writeText(path: string, value: string): Promise<void> {
  await makeDir(dirname(path));
  if (hasIOUtils()) {
    await IOUtils.writeUTF8(toNativePath(path), value, {
      tmpPath: toNativePath(`${path}.tmp`),
    });
    return;
  }
  await OS.File.writeAtomic(toNativePath(path), value, {
    encoding: "utf-8",
    tmpPath: toNativePath(`${path}.tmp`),
  });
}

async function writeImages(
  imagesDir: string,
  images: MinerUImageFile[],
): Promise<void> {
  for (const image of images) {
    const safePath = normalizeSafeRelativePath(image.path);
    if (!safePath) {
      continue;
    }
    await writeBytes(joinPath(imagesDir, safePath), image.bytes);
  }
}

async function writeBytes(path: string, value: Uint8Array): Promise<void> {
  await makeDir(dirname(path));
  if (hasIOUtils()) {
    await IOUtils.write(toNativePath(path), value, {
      tmpPath: toNativePath(`${path}.tmp`),
    });
    return;
  }
  await OS.File.writeAtomic(toNativePath(path), value, {
    tmpPath: toNativePath(`${path}.tmp`),
  });
}

async function readBytes(path: string): Promise<Uint8Array> {
  if (hasIOUtils()) {
    return IOUtils.read(toNativePath(path));
  }
  const value = await OS.File.read(toNativePath(path));
  return typeof value === "string"
    ? new TextEncoder().encode(value)
    : new Uint8Array(value as ArrayBuffer | ArrayLike<number>);
}

async function makeDir(path: string): Promise<void> {
  if (hasIOUtils()) {
    await IOUtils.makeDirectory(toNativePath(path), {
      createAncestors: true,
      ignoreExisting: true,
    });
    return;
  }

  let current = "";
  for (const part of normalizePath(path).split("/").filter(Boolean)) {
    current = current ? joinPath(current, part) : part;
    if (/^[a-z]:$/i.test(current)) {
      current = `${current}/`;
      continue;
    }
    await OS.File.makeDir(toNativePath(current), { ignoreExisting: true });
  }
}

async function exists(path: string): Promise<boolean> {
  if (hasIOUtils()) {
    return IOUtils.exists(toNativePath(path));
  }
  return Boolean(await OS.File.exists(toNativePath(path)));
}

async function movePath(from: string, to: string): Promise<void> {
  await makeDir(dirname(to));
  if (hasIOUtils()) {
    await IOUtils.move(toNativePath(from), toNativePath(to));
    return;
  }
  await OS.File.move(toNativePath(from), toNativePath(to));
}

async function removePath(path: string): Promise<void> {
  if (hasIOUtils()) {
    await IOUtils.remove(toNativePath(path), {
      ignoreAbsent: true,
      recursive: true,
    });
    return;
  }
  if (!(await exists(path))) {
    return;
  }
  const info = await OS.File.stat(toNativePath(path));
  if (info.isDir) {
    await OS.File.removeDir(toNativePath(path), {
      ignoreAbsent: true,
      ignorePermissions: true,
    });
    return;
  }
  await OS.File.remove(toNativePath(path), { ignoreAbsent: true });
}

async function readDir(path: string): Promise<string[]> {
  if (hasIOUtils()) {
    const children = await IOUtils.getChildren(toNativePath(path));
    return children.map((child) => basename(child));
  }

  const names: string[] = [];
  const iterator = new OS.File.DirectoryIterator(toNativePath(path));
  try {
    await iterator.forEach((entry: OS.File.Entry) => {
      if (entry.isDir) {
        names.push(entry.name);
      }
    });
  } finally {
    iterator.close();
  }
  return names;
}

async function openFolder(path: string): Promise<void> {
  const maybeZotero = globalThis as typeof globalThis & {
    Zotero?: {
      File?: {
        reveal?: (path: string) => Promise<void> | void;
      };
      launchFile?: (path: string) => Promise<void> | void;
    };
  };

  if (maybeZotero.Zotero?.File?.reveal) {
    await maybeZotero.Zotero.File.reveal(toNativePath(path));
    return;
  }
  if (maybeZotero.Zotero?.launchFile) {
    await maybeZotero.Zotero.launchFile(toNativePath(path));
  }
}

function hasIOUtils(): boolean {
  return typeof IOUtils !== "undefined";
}

function joinPath(...parts: string[]): string {
  return normalizePath(parts.filter(Boolean).join("/"));
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
}

function normalizeSafeRelativePath(path: string): string | null {
  const normalized = normalizePath(path);
  if (
    !normalized ||
    normalized.startsWith("/") ||
    /^[a-z]:/i.test(normalized)
  ) {
    return null;
  }
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    return null;
  }
  return parts.join("/");
}

function normalizeMinerUImageMarkdownPath(path: string): string | null {
  const safePath = normalizeSafeRelativePath(decodeMarkdownPath(path));
  if (!safePath?.startsWith(`${IMAGES_DIR}/`)) {
    return null;
  }
  return safePath.slice(IMAGES_DIR.length + 1);
}

function decodeMarkdownPath(path: string): string {
  const withoutAnchor = path.split("#", 1)[0] ?? "";
  const withoutQuery = withoutAnchor.split("?", 1)[0] ?? "";
  try {
    return decodeURIComponent(withoutQuery);
  } catch {
    return withoutQuery;
  }
}

function getImageMimeType(path: string): string {
  const extension = path.split(".").pop()?.toLowerCase();
  if (extension === "jpg" || extension === "jpeg") {
    return "image/jpeg";
  }
  if (extension === "webp") {
    return "image/webp";
  }
  if (extension === "gif") {
    return "image/gif";
  }
  return "image/png";
}

function bytesToBase64(bytes: Uint8Array): string {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let output = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1] ?? 0;
    const third = bytes[index + 2] ?? 0;
    const value = (first << 16) | (second << 8) | third;
    output += alphabet[(value >> 18) & 63];
    output += alphabet[(value >> 12) & 63];
    output += index + 1 < bytes.length ? alphabet[(value >> 6) & 63] : "=";
    output += index + 2 < bytes.length ? alphabet[value & 63] : "=";
  }
  return output;
}

function toNativePath(path: string): string {
  if (/^[a-z]:\//i.test(path)) {
    return path.replace(/\//g, "\\");
  }
  return path;
}

function dirname(path: string): string {
  const normalized = normalizePath(path);
  const index = normalized.lastIndexOf("/");
  return index === -1 ? "." : normalized.slice(0, index);
}

function basename(path: string): string {
  const normalized = normalizePath(path);
  const index = normalized.lastIndexOf("/");
  return index === -1 ? normalized : normalized.slice(index + 1);
}

function resolveFsRoot(path: string): string {
  const parts = normalizePath(path).split("/");
  const [key, ...rest] = parts;
  const base = getDirectoryServicePath(key);

  if (!base) {
    return path;
  }
  return joinPath(base, ...rest);
}

function getDirectoryServicePath(key: string | undefined): string | null {
  if (!key) {
    return null;
  }

  const services = (
    globalThis as typeof globalThis & {
      Services?: {
        dirsvc?: {
          get?: (key: string, iface: unknown) => { path?: string };
        };
      };
      Ci?: {
        nsIFile?: unknown;
      };
      Components?: {
        interfaces?: {
          nsIFile?: unknown;
        };
      };
    }
  ).Services;
  const nsIFile =
    (
      globalThis as typeof globalThis & {
        Ci?: { nsIFile?: unknown };
        Components?: { interfaces?: { nsIFile?: unknown } };
      }
    ).Ci?.nsIFile ??
    (
      globalThis as typeof globalThis & {
        Components?: { interfaces?: { nsIFile?: unknown } };
      }
    ).Components?.interfaces?.nsIFile;

  const dirServicePath = services?.dirsvc?.get?.(key, nsIFile)?.path;
  if (dirServicePath) {
    return dirServicePath;
  }

  if (typeof PathUtils !== "undefined") {
    if (key === "TmpD") return PathUtils.tempDir;
    if (key === "ProfD") return PathUtils.profileDir;
  }

  if (typeof OS !== "undefined") {
    if (key === "TmpD") return OS.Constants.Path.tmpDir;
    if (key === "ProfD") return OS.Constants.Path.profileDir;
    if (key === "Home") return OS.Constants.Path.homeDir;
  }

  return null;
}

function makeStamp(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
