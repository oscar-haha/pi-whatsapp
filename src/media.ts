import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { extname, basename } from "node:path";
import { getDataPath } from "./config.js";
import type { WAMessage } from "@whiskeysockets/baileys";
import { downloadMediaMessage, getContentType } from "@whiskeysockets/baileys";

const MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "application/pdf": ".pdf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    ".docx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "application/zip": ".zip",
  "application/json": ".json",
};

export interface InboundMedia {
  path: string;
  descriptor: string;
}

export async function downloadInboundMedia(
  msg: WAMessage,
  maxMb: number,
): Promise<InboundMedia | null> {
  const content = msg.message;
  if (!content) return null;

  const type = getContentType(content);
  if (!type) return null;

  // Unsupported types — return descriptor only
  if (
    type === "audioMessage" ||
    type === "videoMessage" ||
    type === "stickerMessage"
  ) {
    const label =
      type === "audioMessage"
        ? "Audio message — not supported"
        : type === "videoMessage"
          ? "Video message — not supported"
          : "Sticker";
    return { path: "", descriptor: `[${label}]` };
  }

  // Only process image and document messages
  if (type !== "imageMessage" && type !== "documentMessage") {
    return null;
  }

  const mediaMsg = content[type] as Record<string, unknown> | undefined;
  if (!mediaMsg) return null;

  // Check file size
  const fileLength = Number(mediaMsg.fileLength || 0);
  if (fileLength > maxMb * 1024 * 1024) {
    return {
      path: "",
      descriptor: `[File too large: ${Math.round(fileLength / 1024 / 1024)}MB, max ${maxMb}MB]`,
    };
  }

  const dir = getDataPath("media", "inbound");
  mkdirSync(dir, { recursive: true });

  const mimetype = (mediaMsg.mimetype as string) || "application/octet-stream";
  const fileName = mediaMsg.fileName as string | undefined;
  const msgId = msg.key.id || `unknown-${Date.now()}`;

  let ext = MIME_TO_EXT[mimetype] || ".bin";
  if (fileName) {
    const fileExt = extname(fileName);
    if (fileExt) ext = fileExt;
  }

  const savePath = `${dir}/${msgId}${ext}`;

  try {
    const buffer = await downloadMediaMessage(msg, "buffer", {});
    writeFileSync(savePath, buffer as Buffer);
  } catch (err) {
    console.error("[media] Download failed:", err);
    return { path: "", descriptor: "[Media download failed]" };
  }

  const descriptor =
    type === "imageMessage"
      ? "[Image]"
      : `[Document: ${fileName || basename(savePath)}]`;

  return { path: savePath, descriptor };
}

export function prepareOutboundDocument(filePath: string): {
  buffer: Buffer;
  mimetype: string;
  fileName: string;
} {
  const buffer = readFileSync(filePath);
  const fileName = basename(filePath);
  const ext = extname(filePath).toLowerCase();

  // Reverse lookup mimetype
  let mimetype = "application/octet-stream";
  for (const [mime, e] of Object.entries(MIME_TO_EXT)) {
    if (e === ext) {
      mimetype = mime;
      break;
    }
  }

  return { buffer, mimetype, fileName };
}

export function cleanupOldMedia(maxAgeMs: number): void {
  const dir = getDataPath("media", "inbound");
  try {
    const files = readdirSync(dir);
    const now = Date.now();

    for (const file of files) {
      const fullPath = `${dir}/${file}`;
      try {
        const stat = statSync(fullPath);
        if (now - stat.mtimeMs > maxAgeMs) {
          unlinkSync(fullPath);
        }
      } catch {
        // skip
      }
    }
  } catch {
    // dir doesn't exist yet
  }
}
