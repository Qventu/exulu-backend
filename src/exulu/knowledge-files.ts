import { extname } from "node:path";
import type { allFileTypes } from "@EXULU_TYPES/file-types";
import { getS3ObjectBytes } from "@SRC/uppy";
import type { ExuluConfig } from "./app";
import { extractDocument } from "./attachment-text";
import { documentMaxPages } from "./document-cache/keys";

const text = [".txt", ".md", ".csv", ".json", ".srt", ".html"] as const;
const documents: allFileTypes[] = [...text, ".pdf", ".docx", ".xlsx", ".pptx"];
const images: allFileTypes[] = [".png", ".jpg", ".jpeg", ".gif", ".webp"];
const media: allFileTypes[] = [".mp3", ".wav", ".m4a", ".mp4", ".mpeg"];
export const fileKinds = ["documents", "images", "media", "all"] as const;
export type FileKind = (typeof fileKinds)[number];
export const knowledgeFileTypes: Record<FileKind, allFileTypes[]> = {
  documents,
  images,
  media,
  all: [...documents, ...images, ...media, ".doc", ".xls", ".ppt"],
};

// The item form and import wizard both use the shared upload directory.
// Never let an item direct a worker to read an arbitrary bucket, tenant,
// private upload or internal document cache.
export function knowledgeFile(stored: string, kind: FileKind, config: ExuluConfig) {
  const uploads = config.fileUploads;
  if (!uploads?.s3Bucket) throw new Error("File uploads are not configured.");
  const prefix = uploads.s3prefix?.replace(/\/+$/, "");
  const directory = [uploads.s3Bucket, prefix, "global"].filter(Boolean).join("/") + "/";
  const filename = stored.slice(directory.length);
  if (!stored.startsWith(directory) || !filename || /[\\/\0]/.test(filename)) {
    throw new Error("Use a shared Knowledge upload from this workspace.");
  }
  const extension = extname(filename).toLowerCase() as allFileTypes;
  if (!knowledgeFileTypes[kind].includes(extension))
    throw new Error("Unsupported file type for this field.");
  return { key: stored.slice(uploads.s3Bucket.length + 1), filename, extension };
}

export async function readKnowledgeFile(stored: string, kind: FileKind, config: ExuluConfig) {
  const { key, filename, extension } = knowledgeFile(stored, kind, config);
  // Media and legacy binaries remain downloadable attachments.
  if (!documents.includes(extension)) return "";
  const bytes = await getS3ObjectBytes(key, config);
  if (text.some((ext) => ext === extension)) return bytes.toString("utf8").replace(/\0/g, "");
  const extracted = await extractDocument({
    bytes,
    filename,
    exuluConfig: config,
    maxPages: documentMaxPages(),
  });
  if (extracted.tooLong) throw new Error(extracted.text);
  return extracted.text;
}
