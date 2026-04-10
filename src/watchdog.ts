import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  getContentType,
  type WASocket,
  type WAMessage,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import {
  mkdirSync,
  copyFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

import { getSettings, getDataPath } from "./config.js";
import { loadWhitelist, isWhitelisted, shouldProcessGroupMessage } from "./filter.js";
import { MessageHistory } from "./history.js";
import { ReconnectManager } from "./reconnect.js";
import { SessionManager } from "./session.js";
import { EchoTracker } from "./echo.js";
import { createApiServer } from "./api.js";
import { downloadInboundMedia } from "./media.js";
import { cleanupOldMedia } from "./media.js";
import type { HistoryEntry } from "./types.js";

const settings = getSettings();
const logger = pino({ level: "silent" });

// State
let sock: WASocket | null = null;
let connected = false;
const startTime = Date.now();

// Components
const history = new MessageHistory(settings);
const reconnectManager = new ReconnectManager(settings.reconnect);
const sessionManager = new SessionManager(settings);
const echoTracker = new EchoTracker();

// Ensure data directories exist
mkdirSync(getDataPath("auth"), { recursive: true });
mkdirSync(getDataPath("media", "inbound"), { recursive: true });
mkdirSync(getDataPath("history"), { recursive: true });

// Load config
loadWhitelist();
history.restore();
history.startPeriodicFlush();

// Periodic media cleanup (every hour, remove files older than 24h)
setInterval(() => cleanupOldMedia(24 * 60 * 60 * 1000), 60 * 60 * 1000);

// Start HTTP API
const apiServer = createApiServer({
  getSocket: () => sock,
  history,
  echoTracker,
  settings,
  isConnected: () => connected,
  startTime,
});

apiServer.listen(settings.apiPort, "127.0.0.1", () => {
  console.log(`[api] Listening on http://127.0.0.1:${settings.apiPort}`);
});

// Credential backup helpers
function backupCreds(): void {
  const credsPath = getDataPath("auth", "creds.json");
  const backupPath = getDataPath("auth", "creds.json.bak");
  if (existsSync(credsPath)) {
    try {
      copyFileSync(credsPath, backupPath);
    } catch {
      // non-fatal
    }
  }
}

function restoreCredsIfNeeded(): void {
  const credsPath = getDataPath("auth", "creds.json");
  const backupPath = getDataPath("auth", "creds.json.bak");

  if (!existsSync(credsPath) && existsSync(backupPath)) {
    console.log("[watchdog] Restoring credentials from backup");
    copyFileSync(backupPath, credsPath);
  } else if (existsSync(credsPath)) {
    // Check if creds file is empty/corrupt
    try {
      const raw = readFileSync(credsPath, "utf-8");
      JSON.parse(raw);
    } catch {
      if (existsSync(backupPath)) {
        console.log("[watchdog] Creds corrupt, restoring from backup");
        copyFileSync(backupPath, credsPath);
      }
    }
  }
}

// Extract text from a WAMessage
function extractText(msg: WAMessage): string {
  const content = msg.message;
  if (!content) return "";

  if (content.conversation) return content.conversation;
  if (content.extendedTextMessage?.text) return content.extendedTextMessage.text;
  if (content.imageMessage?.caption) return content.imageMessage.caption;
  if (content.documentMessage?.caption) return content.documentMessage.caption;
  if (content.videoMessage?.caption) return content.videoMessage.caption;

  return "";
}

// Extract @-mentioned JIDs from a message
function extractMentions(msg: WAMessage): string[] {
  const content = msg.message;
  if (!content) return [];

  if (content.extendedTextMessage?.contextInfo?.mentionedJid) {
    return content.extendedTextMessage.contextInfo.mentionedJid;
  }

  return [];
}

// Get sender name from message
function getSenderName(msg: WAMessage, entry: { name: string }): string {
  const pushName = msg.pushName;
  if (pushName) return pushName;

  // Fall back to whitelist name for DMs
  return entry.name;
}

// Main connection function
async function connectToWhatsApp(): Promise<void> {
  restoreCredsIfNeeded();

  const authDir = getDataPath("auth");
  const { state, saveCreds } = await useMultiFileAuthState(authDir);

  sock = makeWASocket({
    auth: state,
    logger,
    browser: ["pi-whatsapp", "Desktop", "1.0.0"],
  });

  // Save credentials on update + backup
  sock.ev.on("creds.update", async () => {
    await saveCreds();
    backupCreds();
  });

  // Connection state management
  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;

    // Handle QR code for authentication
    if (qr) {
      console.log("[watchdog] Scan this QR code with WhatsApp:");
      // Dynamic import qrcode-terminal if available, otherwise print raw
      import("qrcode-terminal")
        .then((qrt) => qrt.generate(qr, { small: true }))
        .catch(() => {
          console.log("[watchdog] QR string (use a QR renderer):", qr);
        });
    }

    if (connection === "open") {
      connected = true;
      reconnectManager.onHealthy();
      console.log("[watchdog] Connected to WhatsApp");

      // Notify if was offline >5 min
      const offlineDuration = reconnectManager.getOfflineDuration();
      if (offlineDuration && offlineDuration > 5 * 60 * 1000) {
        const minutes = Math.round(offlineDuration / 60000);
        console.log(`[watchdog] Was offline for ${minutes} minutes`);
      }
    }

    if (connection === "close") {
      connected = false;
      reconnectManager.onDisconnect();

      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;

      if (isLoggedOut) {
        console.error(
          "[watchdog] Logged out from WhatsApp. Please re-authenticate.",
        );
        return;
      }

      if (reconnectManager.shouldRetry()) {
        const delay = reconnectManager.getNextDelay();
        console.log(
          `[watchdog] Disconnected (status ${statusCode}), reconnecting in ${delay}ms`,
        );
        setTimeout(connectToWhatsApp, delay);
      } else {
        console.error(
          "[watchdog] Max reconnection attempts reached. Giving up.",
        );
      }
    }
  });

  // Message handler
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    // Skip historical messages on initial sync
    if (type !== "notify") return;

    for (const msg of messages) {
      try {
        await handleMessage(msg);
      } catch (err) {
        console.error("[watchdog] Error handling message:", err);
      }
    }
  });
}

async function handleMessage(msg: WAMessage): Promise<void> {
  // Skip own messages
  if (msg.key.fromMe) return;

  // Skip echo
  if (msg.key.id && echoTracker.isEcho(msg.key.id)) return;

  const jid = msg.key.remoteJid;
  if (!jid) return;

  // Skip status broadcasts
  if (jid === "status@broadcast") return;

  // Check whitelist
  const entry = isWhitelisted(jid);
  if (!entry) return;

  // Check group mention requirement
  if (entry.type === "group") {
    const botJid = sock?.user?.id || "";
    const mentions = extractMentions(msg);
    if (!shouldProcessGroupMessage(jid, mentions, botJid)) {
      // Still record in history even if not triggered
      recordHistory(msg, jid, entry.name);
      return;
    }
  }

  const text = extractText(msg);
  const senderName = getSenderName(msg, entry);

  // Handle media
  const media = await downloadInboundMedia(msg, settings.mediaMaxMb);
  const mediaFiles: string[] = [];

  // Record in history
  const historyEntry = recordHistory(msg, jid, senderName, media);

  if (media?.path) {
    mediaFiles.push(media.path);
  }

  // Only trigger session if there's text or meaningful media
  const messageText = text || media?.descriptor || "";
  if (!messageText) return;

  // Feed to session manager
  const formattedHistory = history.formatForContext(jid);
  sessionManager.handleMessage(
    jid,
    entry.name,
    formattedHistory,
    messageText,
    mediaFiles,
  );
}

function recordHistory(
  msg: WAMessage,
  jid: string,
  senderName: string,
  media?: { path: string; descriptor: string } | null,
): HistoryEntry {
  const text = extractText(msg);
  const contentType = getContentType(msg.message || {});

  let type: HistoryEntry["type"] = "text";
  if (contentType === "imageMessage") type = "image";
  else if (contentType === "documentMessage") type = "document";
  else if (contentType === "audioMessage") type = "audio";
  else if (contentType === "videoMessage") type = "video";
  else if (contentType === "stickerMessage") type = "sticker";

  const entry: HistoryEntry = {
    id: msg.key.id || `unknown-${Date.now()}`,
    jid,
    sender: msg.key.participant || msg.key.remoteJid || "",
    senderName,
    timestamp: (msg.messageTimestamp as number) * 1000 || Date.now(),
    type,
    text,
    mediaPath: media?.path || undefined,
    mediaDescriptor: media?.descriptor || undefined,
  };

  history.push(jid, entry);
  return entry;
}

// Graceful shutdown
function shutdown(): void {
  console.log("\n[watchdog] Shutting down...");
  history.stopPeriodicFlush();
  history.flush();
  echoTracker.cleanup();
  reconnectManager.cleanup();
  sessionManager.killAll();
  apiServer.close();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Start
console.log("[watchdog] Starting pi-whatsapp watchdog...");
connectToWhatsApp().catch((err) => {
  console.error("[watchdog] Fatal error:", err);
  process.exit(1);
});
