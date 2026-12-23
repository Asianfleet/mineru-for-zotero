export type MinerUBoxType = string;

export interface AttachmentRef {
  id: number;
  key: string;
  libraryID: number;
  fileName: string;
  filePath: string;
  mtime: number;
}

export type CropRect = [number, number, number, number, number, number, number];
export interface NormalizedBox {
  crop?: CropRect;
  extraCrops?: [string, CropRect][];
  rawIndex: number;
  page: number;
  type: MinerUBoxType;
  bbox: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  markdown: string;
  formula: string | null;
  imagePath?: string | null;
  tableFormats?: Partial<Record<TableCopyTextFormat, string>>;
}

export interface MinerUImageFile {
  path: string;
  bytes: Uint8Array;
}

export interface MinerUImageReadResult {
  path: string;
  mime: string;
  bytes: Uint8Array;
  dataURL: string;
}

export interface ParseManifest {
  compact?: boolean;
  attachmentID: number;
  attachmentKey: string;
  libraryID: number;
  fileName: string;
  pdfMtime: number;
  parsedAt: string;
  mineruTaskID: string;
  resultVersion: 1;
  status: "ready" | "failed";
  error?: string;
}

export interface LiteParseManifest {
  attachmentID: number;
  attachmentKey: string;
  libraryID: number;
  fileName: string;
  pdfMtime: number;
  parsedAt: string;
  mineruTaskID: string;
  resultVersion: 1;
  source: "online" | "local";
  mode: "lite";
  status: "ready";
}

export type OverlayMode = "all" | "hover" | "off";
export type FormulaCopyMode = "with-dollar" | "without-dollar";
export type TableCopyTextFormat = "latex" | "markdown" | "html" | "tsv";
export type TableCopyFormat = TableCopyTextFormat | "image";
