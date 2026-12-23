import { getApiKey } from "../utils/prefs";
import { getMinerUStorageRoot } from "./preferenceScript";
import type { showMessage as notifyUser } from "./parseManager";
import {
  createMinerUClient,
  type MinerUClient,
  type MinerUParseResult,
  type MinerUParseMode,
} from "./mineruClient";
import { isSafeRelativePath, toNativePath } from "./mineruClient/path";
import { sanitizeErrorDetail } from "./mineruClient/http";
import {
  extractPages,
  normalizeImagePath,
  normalizeMinerUBoxes,
} from "./boxNormalizer";
import {
  exists,
  writeBytes,
  readBytes,
  writeJson,
  readJson,
  removePath,
  readDir,
  joinPath,
  resolveFsRoot,
  writeText,
} from "./storage";
import type { AttachmentRef, MinerUImageFile } from "./domain";

export interface PartJob {
  taskID: string;
  result: MinerUParseResult;
  finish?: (committed: boolean) => Promise<void>;
}
interface Options {
  file: string;
  enabled: boolean;
  client: MinerUClient;
  ref: Pick<AttachmentRef, "key" | "libraryID">;
  mode: MinerUParseMode;
  source: string;
  endpoint: string;
  keepImages: boolean;
  poll: (id: string, split: boolean) => Promise<void>;
  phase: (phase: "submit" | "poll" | "download") => void;
  notify: (
    label: string,
    kind: "split-progress" | "split-resume" | "split-cached",
  ) => void;
}
interface JobConfig {
  digest: string;
  mode: MinerUParseMode;
  source: string;
  endpoint: string;
  keepImages: boolean;
  count: number;
  used: number;
  limit: number;
}
const splitLimit = 200;
const splitBusy = new Set<string>();
const cacheRoot = () =>
  joinPath(resolveFsRoot(getMinerUStorageRoot()), "split-cache-v1");
const ttl = 7 * 24 * 60 * 60 * 1000;
const internal = Zotero.Utilities
  .Internal as typeof Zotero.Utilities.Internal & {
  subprocess: (cmd: string, args: string[]) => Promise<string>;
};
async function qpdf() {
  for (const p of [
    "/opt/homebrew/bin/qpdf",
    "/usr/local/bin/qpdf",
    "/usr/bin/qpdf",
  ])
    if (await exists(p)) return p;
  throw Error("qpdf unavailable");
}
async function splitDigest(file: string) {
  const output = await internal.subprocess("/usr/bin/shasum", [
    "-a",
    "256",
    "--",
    file,
  ]);
  const digest = output.match(/[a-f0-9]{64}/)?.[0];
  if (!digest) throw Error("Missing file digest");
  return digest;
}
export async function sweepSplits(root = cacheRoot(), now = Date.now()) {
  if (!(await exists(root))) return;
  for (const name of await readDir(root)) {
    if (!/^\d+-[A-Z0-9]{8}-[a-f0-9]{64}$/.test(name)) continue;
    const dir = joinPath(root, name);
    try {
      const job = (await readJson(joinPath(dir, "job.json"))) as JobConfig;
      if (now - job.used > ttl && !splitBusy.has(dir)) await removePath(dir);
    } catch (e) {
      Zotero.debug(String(e));
    }
  }
}
async function splitCount(path: string) {
  const value = (
    await internal.subprocess(await qpdf(), [
      "--warning-exit-0",
      "--show-npages",
      path,
    ])
  ).trim();
  if (!/^[1-9]\d*$/.test(value))
    throw new Error("qpdf could not verify the PDF page count");
  return Number(value);
}
async function splitRange<T>(
  file: string,
  first: number,
  last: number,
  callback: (path: string) => Promise<T>,
) {
  const dir = Zotero.File.pathToFile(PathUtils.tempDir);
  dir.append("mineru-split");
  dir.createUnique(1, 0o700);
  try {
    const temp = dir.clone();
    temp.append("pages-" + first + "-" + last + ".pdf");
    await Zotero.Utilities.Internal.exec(await qpdf(), [
      "--warning-exit-0",
      "--empty",
      "--pages",
      file,
      first + "-" + last,
      "--",
      temp.path,
    ]);
    if ((await splitCount(temp.path)) !== last - first + 1)
      throw new Error("qpdf split length mismatch");
    return await callback(temp.path);
  } finally {
    dir.remove(true);
  }
}
function splitImages(value: unknown, prefix: string, key = ""): unknown {
  if (typeof value === "string") {
    if (["image_path", "img_path", "imagePath"].includes(key) && value) {
      const path = normalizeImagePath(value);
      if (!path) throw new Error("Invalid image path");
      return "images/" + prefix + path.replace(/^images\//, "");
    }
    return value.replace(
      /(\]\(\s*<?|\bsrc\s*=\s*["'])<*(?:\.\/)?images\//gi,
      "$1images/" + prefix,
    );
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const k of Object.keys(record))
      record[k] = splitImages(record[k], prefix, k);
  }
  return value;
}
type Layout = ReturnType<typeof extractPages>[number];
type State = {
  status: "submitted" | "download" | "failed" | "ready";
  taskID: string;
  first: number;
  last: number;
};
export function partPages(
  result: MinerUParseResult,
  first: number,
  last: number,
): Layout[] {
  if (result.kind === "lite") {
    if (!result.markdown.trim()) throw Error("Missing Markdown");
    return [];
  }
  const pages = extractPages(result.rawResult);
  if (pages.length !== last - first + 1) throw Error("Incomplete PDF layout");
  const ordered: Layout[] = [];
  for (const [i, page] of pages.entries()) {
    const n = Number(page.pageNo ?? (page.page_idx ?? i) + 1);
    if (!Number.isInteger(n) || n < 1 || n > pages.length || ordered[n - 1])
      throw Error("Invalid PDF page index");
    ordered[n - 1] = {
      ...page,
      page_idx: first + n - 2,
      ...(page.pageNo != null ? { pageNo: first + n - 1 } : {}),
    };
  }
  return ordered;
}
function checkpoint(dir: string, first: number, last: number) {
  const base = joinPath(dir, String(first)),
    file = joinPath(base, "state.json");
  const save = (status: State["status"], taskID: string) =>
    writeJson(file, { status, taskID, first, last });
  return {
    save,
    async state() {
      if (!(await exists(file))) return;
      const state = (await readJson(file)) as State;
      if (state.first !== first || state.last !== last || !state.taskID)
        throw Error("Invalid checkpoint");
      return state;
    },
    async store(taskID: string, result: MinerUParseResult, keep: boolean) {
      partPages(result, first, last);
      const paths: string[] = [];
      if (result.kind === "precise" && keep)
        for (const image of result.images ?? []) {
          if (!isSafeRelativePath(image.path))
            throw Error("Invalid image path");
          await writeBytes(
            joinPath(base, "images", String(paths.length)),
            image.bytes,
          );
          paths.push(image.path);
        }
      await writeText(
        joinPath(base, "part.json"),
        JSON.stringify({ result: { ...result, images: undefined }, paths }),
      );
      await save("ready", taskID);
    },
    async load(withImages: boolean) {
      const { result, paths } = (await readJson(
        joinPath(base, "part.json"),
      )) as { result: MinerUParseResult; paths: string[] };
      partPages(result, first, last);
      if (result.kind === "precise") {
        result.images = [];
        for (const [i, path] of paths.entries()) {
          const img = joinPath(base, "images", String(i));
          if (!isSafeRelativePath(path) || !(await exists(img)))
            throw Error("Invalid image cache");
          if (withImages)
            result.images.push({ path, bytes: await readBytes(img) });
        }
      }
      return result;
    },
  };
}
async function runPart(
  o: Options,
  file: string,
  cp?: ReturnType<typeof checkpoint>,
  prior?: State,
) {
  o.phase("submit");
  const { taskID } = prior ?? (await o.client.submitPdf(file));
  if (!prior) await cp?.save("submitted", taskID);
  try {
    if (prior?.status !== "download") {
      o.phase("poll");
      await o.poll(taskID, !!cp);
      await cp?.save("download", taskID);
    }
    o.phase("download");
    return { taskID, result: await o.client.downloadResult(taskID) };
  } catch (e) {
    const err = e as { terminal?: boolean; status?: number };
    if (err?.terminal || err?.status === 404 || err?.status === 410)
      await cp?.save("failed", taskID);
    throw e;
  }
}
export async function runParts(o: Options): Promise<PartJob> {
  const { file, mode, ref, endpoint, source, keepImages } = o;
  if (!o.enabled) return runPart(o, file);
  const count = await splitCount(file);
  if (count <= splitLimit) return runPart(o, file);
  const digest = await splitDigest(file);
  const folder = joinPath(
    cacheRoot(),
    ref.libraryID + "-" + ref.key + "-" + digest,
  );
  if (splitBusy.has(folder)) throw Error("Already parsing this PDF");
  splitBusy.add(folder);
  try {
    const job = joinPath(folder, "job.json");
    const config = {
      digest,
      mode,
      source,
      endpoint,
      keepImages,
      count,
      limit: splitLimit,
    };
    const touch = () => writeJson(job, { ...config, used: Date.now() });
    if (await exists(job)) {
      const old = (await readJson(job)) as JobConfig;
      if (
        (Object.keys(config) as (keyof typeof config)[]).some(
          (k) => old[k] !== config[k],
        )
      )
        await removePath(folder);
    }
    const parts = [];
    for (let first = 1; first <= count; first += splitLimit) {
      await touch();
      const last = Math.min(count, first + splitLimit - 1);
      const label = first + "–" + last;
      const cp = checkpoint(folder, first, last);
      const prior = await cp.state();
      if (prior?.status === "ready") {
        try {
          if ((await cp.load(false)).kind !== mode)
            throw Error("Wrong cache mode");
        } catch {
          prior.status = "download";
          await cp.save("download", prior.taskID);
        }
      }
      if (prior?.status === "ready") {
        o.notify(label, "split-cached");
        parts.push({ cp, first, last, taskID: prior.taskID });
        continue;
      }
      const resume =
        prior?.status === "download" || prior?.status === "submitted";
      o.notify(label, resume ? "split-resume" : "split-progress");
      const { taskID, result } = resume
        ? await runPart(o, file, cp, prior)
        : await splitRange(file, first, last, (path) => runPart(o, path, cp));
      if (result.kind !== mode) throw Error("Unexpected parse mode");
      try {
        partPages(result, first, last);
      } catch (e) {
        await cp.save("failed", taskID);
        throw e;
      }
      await cp.store(taskID, result, keepImages);
      parts.push({ cp, first, last, taskID });
    }
    if ((await splitDigest(file)) !== digest)
      throw Error("PDF changed during parsing");
    const pages: Layout[] = [],
      images: MinerUImageFile[] = [],
      texts: string[] = [];
    for (const { first, last, cp } of parts) {
      const result = await cp.load(true),
        prefix = "p" + first + "-";
      texts.push(String(splitImages(result.markdown, prefix)));
      for (const page of partPages(result, first, last))
        pages.push(splitImages(page, prefix) as Layout);
      if (result.kind === "precise")
        for (const image of result.images ?? [])
          images.push({ ...image, path: prefix + image.path });
    }
    const markdown = texts.join("\n\n");
    const rawResult = {
      pdf_info: pages,
      parts: parts.map(({ first, last, taskID }) => ({ first, last, taskID })),
    };
    if (mode === "precise" && !normalizeMinerUBoxes(rawResult).length) {
      for (const part of parts) await part.cp.save("failed", part.taskID);
      throw Error("Empty split layout");
    }
    return {
      taskID: parts.map((p) => p.taskID).join(","),
      result:
        mode === "lite"
          ? { kind: mode, markdown }
          : { kind: mode, markdown, rawResult, images },
      async finish(committed) {
        try {
          if (committed) await removePath(folder);
        } catch (e) {
          Zotero.debug(String(e));
        } finally {
          splitBusy.delete(folder);
        }
      },
    };
  } catch (e) {
    splitBusy.delete(folder);
    throw e;
  }
}

export async function splitCheck(
  item: Zotero.Item,
  showMessage: typeof notifyUser,
) {
  try {
    const file = await item.getFilePathAsync();
    if (!file) throw Error("PDF unavailable");
    const total = await splitCount(file);
    if (total <= splitLimit)
      return showMessage("split-ok", { ranges: "1–" + total });
    const temp = Zotero.File.pathToFile(PathUtils.tempDir);
    temp.append("mineru-check");
    temp.createUnique(1, 0o700);
    try {
      const ranges: string[] = [];
      for (let first = 1; first <= total; first += splitLimit) {
        const last = Math.min(total, first + splitLimit - 1);
        await splitRange(file, first, last, async () => {
          const cp = checkpoint(temp.path, first, last);
          await cp.store(
            "offline",
            { kind: "lite", markdown: "offline" },
            false,
          );
          if (
            (await checkpoint(temp.path, first, last).load(false)).markdown !==
            "offline"
          )
            throw Error("Checkpoint verification failed");
        });
        ranges.push(first + "–" + last);
      }
      showMessage("split-verified", { ranges: ranges.join(", ") });
    } finally {
      temp.remove(true);
    }
  } catch (e) {
    showMessage("parse-error-generic", {
      message: sanitizeErrorDetail(String(e)),
    });
  }
}
export async function recoverMinerUDownload(
  item: Zotero.Item,
  showMessage: typeof notifyUser,
) {
  let lock: string | undefined;
  try {
    const file = await item.getFilePathAsync();
    if (!file) throw Error("PDF unavailable");
    const digest = await splitDigest(file);
    const dir = joinPath(
      cacheRoot(),
      item.libraryID + "-" + item.key + "-" + digest,
    );
    if (splitBusy.has(dir)) throw Error("Already running");
    splitBusy.add(dir);
    lock = dir;
    const job = joinPath(dir, "job.json");
    if (!(await exists(job))) throw Error("No matching split job");
    const config = (await readJson(job)) as JobConfig;
    if (
      config.source !== "online" ||
      config.mode !== "precise" ||
      config.digest !== digest ||
      config.limit !== splitLimit ||
      config.count !== (await splitCount(file))
    )
      throw Error("No matching online precise job");
    for (let first = 1; first <= config.count; first += splitLimit) {
      const last = Math.min(config.count, first + splitLimit - 1);
      const cp = checkpoint(dir, first, last),
        state = await cp.state();
      if (state?.status !== "download") continue;
      const result = await createMinerUClient({
        apiKey: getApiKey().trim(),
      }).downloadResult(state.taskID);
      if (result.kind !== "precise") throw Error("Unexpected mode");
      await cp.store(state.taskID, result, config.keepImages);
      await writeJson(job, { ...config, used: Date.now() });
      showMessage("zip-restored", { info: first + "–" + last });
      return;
    }
    throw Error("No pending download");
  } catch (e) {
    showMessage("parse-error-generic", {
      message: sanitizeErrorDetail(String(e)),
    });
  } finally {
    if (lock) splitBusy.delete(lock);
  }
}
