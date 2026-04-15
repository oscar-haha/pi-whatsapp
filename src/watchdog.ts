import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  getContentType,
  type WASocket,
  type WAMessage,
} from "baileys";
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
import { loadWhitelist, isWhitelisted, shouldProcessGroupMessage, getRelatedJids, getWhitelist } from "./filter.js";
import { MessageHistory } from "./history.js";
import { ReconnectManager } from "./reconnect.js";
import { SessionManager } from "./session.js";
import { EchoTracker } from "./echo.js";
import { createApiServer } from "./api.js";
import { downloadInboundMedia, cleanupOldMedia } from "./media.js";
import { parseCommand, generateHelpText, discoverArtifacts, generateResumeList, selectResumeOption, appendCommandHistory } from "./commands.js";
import { fetchAllQuotas, formatLimits, fetchCombos, formatCombos } from "./omni.js";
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
sessionManager.setHistory(history);
const echoTracker = new EchoTracker();
const processedIncoming = new Set<string>(); // Track processed incoming message IDs
const PROCESSED_MSG_TTL = 60 * 60 * 1000; // Keep for 1 hour

// Pending forwards — hold forwarded messages until the user says what to do with them
interface PendingForward {
  text: string;
  mediaFiles: string[];
  mediaDescriptor: string;
  timestamp: number;
  timeoutId: ReturnType<typeof setTimeout>;
}
const pendingForwards = new Map<string, PendingForward>(); // jid → pending forward
const FORWARD_TIMEOUT_MS = 5 * 60 * 1000; // 5 min to respond before forward is discarded

// Ensure data directories exist
mkdirSync(getDataPath("auth"), { recursive: true });
mkdirSync(getDataPath("media", "inbound"), { recursive: true });
mkdirSync(getDataPath("history"), { recursive: true });

// Load config
loadWhitelist();

// Set up fallback sender — when pi doesn't use whatsapp-send, auto-send the response
sessionManager.setSendFallback(async (jid: string, text: string) => {
  if (!sock || !connected) {
    console.error("[watchdog] Cannot fallback-send: not connected");
    return;
  }
  try {
    await sock.sendPresenceUpdate("composing", jid);
    const { chunkMessage } = await import("./format.js");
    const chunks = chunkMessage(text, settings.textChunkLimit);
    for (const chunk of chunks) {
      const result = await sock.sendMessage(jid, { text: chunk });
      if (result?.key.id) echoTracker.track(result.key.id);
    }
    await sock.sendPresenceUpdate("paused", jid);
    // Record bot reply in history
    history.push(jid, {
      id: `bot-fallback-${Date.now()}`,
      jid,
      sender: "bot",
      senderName: "Bot",
      timestamp: Date.now(),
      type: "text",
      text,
    });
    console.log(`[watchdog] Fallback sent ${chunks.length} chunk(s) to ${jid}`);
  } catch (err) {
    console.error("[watchdog] Fallback send error:", err);
  }
});

sessionManager.startHealthCheck();
history.restore();
history.startPeriodicFlush();

// Periodic media cleanup (every hour, remove files older than 24h)
setInterval(() => cleanupOldMedia(24 * 60 * 60 * 1000), 60 * 60 * 1000);

// Start HTTP API
const apiServer = createApiServer({
  getSocket: () => sock,
  history,
  sessionManager,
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

// Check if a message is forwarded
function isForwarded(msg: WAMessage): boolean {
  const content = msg.message;
  if (!content) return false;

  const types = [
    content.extendedTextMessage?.contextInfo,
    content.imageMessage?.contextInfo,
    content.documentMessage?.contextInfo,
    content.videoMessage?.contextInfo,
  ];
  return types.some((ctx) => ctx?.isForwarded === true || (ctx?.forwardingScore ?? 0) > 0);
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
  const { version } = await fetchLatestBaileysVersion();
  console.log(`[watchdog] Using WA version: ${version.join(".")}`);

  sock = makeWASocket({
    auth: state,
    version,
    logger,
    browser: ["pi-whatsapp", "Desktop", "1.0.0"],
  });

  // Save credentials on update + backup
  sock.ev.on("creds.update", async () => {
    await saveCreds();
    backupCreds();
  });

  // Connection state management
  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    // Handle QR code for authentication
    if (qr) {
      console.log("\n[watchdog] Scan this QR code with WhatsApp:\n");
      try {
        const qrt = await import("qrcode-terminal");
        qrt.default.generate(qr, { small: true });
      } catch (e) {
        console.log("[watchdog] QR render failed:", e);
        console.log("[watchdog] QR string:", qr);
      }
      console.log("");
    }

    if (connection === "open") {
      connected = true;
      reconnectManager.onHealthy();
      console.log("[watchdog] Connected to WhatsApp");

      // Pre-fetch group metadata to establish encryption sessions for whitelisted groups
      const wl = getWhitelist();
      for (const g of wl.groups) {
        try {
          await sock!.groupMetadata(g.id);
          console.log(`[watchdog] Fetched group metadata: ${g.name} (${g.id})`);
        } catch (err) {
          console.log(`[watchdog] Failed to fetch group metadata for ${g.name}: ${err}`);
        }
      }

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
    console.log(`[watchdog] messages.upsert: type=${type}, count=${messages.length}`);
    for (const msg of messages) {
      console.log(`[watchdog]   from=${msg.key.remoteJid} fromMe=${msg.key.fromMe} type=${type} id=${msg.key.id}`);
    }

    for (const msg of messages) {
      // For "append" (historical/offline) messages, only process recent ones (last 5 min)
      if (type !== "notify") {
        const msgTime = (msg.messageTimestamp as number) * 1000 || 0;
        const age = Date.now() - msgTime;
        if (age > 5 * 60 * 1000) {
          console.log(`[watchdog] Skipping old append message (${Math.round(age / 60000)}m old): ${msg.key.id}`);
          continue;
        }
        console.log(`[watchdog] Processing recent append message (${Math.round(age / 1000)}s old): ${msg.key.id}`);
      }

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
  if (msg.key.fromMe) {
    console.log("[watchdog] Skipping own message");
    return;
  }

  // Skip echo
  if (msg.key.id && echoTracker.isEcho(msg.key.id)) return;

  // Skip already processed incoming messages
  if (msg.key.id && processedIncoming.has(msg.key.id)) {
    console.log(`[watchdog] Skipping already processed message: ${msg.key.id}`);
    return;
  }

  const jid = msg.key.remoteJid;
  if (!jid) return;

  // Skip status broadcasts
  if (jid === "status@broadcast") return;

  // Check whitelist
  const entry = isWhitelisted(jid);
  if (!entry) {
    console.log(`[watchdog] Not whitelisted: ${jid}`);
    return;
  }
  console.log(`[watchdog] Whitelisted: ${jid} → ${entry.name}`);

  // Check group mention requirement
  if (entry.type === "group") {
    const botJid = sock?.user?.id || "";
    const botLid = (sock?.user as any)?.lid || "";
    const mentions = extractMentions(msg);
    // console.log(`[watchdog] Group check: botJid=${botJid} botLid=${botLid} mentions=${JSON.stringify(mentions)}`);
    if (!shouldProcessGroupMessage(jid, mentions, botJid, botLid)) {
      // Still record in history even if not triggered
      recordHistory(msg, jid, entry.name);
      return;
    }
  }

  const text = extractText(msg);
  const senderName = getSenderName(msg, entry);

  // Command handling (intercept before session routing)
  if (text && text.trim().startsWith("/")) {
    const cmd = parseCommand(text);
    if (cmd) {
      if (msg.key.id) {
        processedIncoming.add(msg.key.id);
        setTimeout(() => processedIncoming.delete(msg.key.id!), PROCESSED_MSG_TTL);
      }
      
      // We process the command directly and don't forward it to the session manager
      await handleCommand(cmd, jid, entry.name);
      return; // Skip normal message handling
    }
  }

  // Skip empty messages (often caused by Bad MAC encryption errors)
  const media = await downloadInboundMedia(msg, settings.mediaMaxMb);
  const hasContent = text.trim().length > 0 || (media && media.path);
  if (!hasContent) {
    console.log(`[watchdog] Skipping empty message from ${jid} (possible Bad MAC)`);
    return;
  }

  const mediaFiles: string[] = [];

  // Record in history (only non-empty messages)
  const historyEntry = recordHistory(msg, jid, senderName, media);

  if (media?.path) {
    mediaFiles.push(media.path);
  }

  const messageText = text || media?.descriptor || "";

  // Mark as processed
  if (msg.key.id) {
    processedIncoming.add(msg.key.id);
    // Clean up old entries after TTL
    setTimeout(() => processedIncoming.delete(msg.key.id!), PROCESSED_MSG_TTL);
  }

  // Handle forwarded messages — hold until user says what to do
  if (isForwarded(msg)) {
    console.log(`[watchdog] Forwarded message from ${senderName} — holding for instruction`);

    // Clear any existing pending forward for this JID
    const existing = pendingForwards.get(jid);
    if (existing) clearTimeout(existing.timeoutId);

    const timeoutId = setTimeout(async () => {
      pendingForwards.delete(jid);
      if (sock && connected) {
        try {
          const result = await sock.sendMessage(jid, { text: "⏰ Forwarded message expired (5 min). Forward it again if needed." });
          if (result?.key.id) echoTracker.track(result.key.id);
        } catch { /* non-fatal */ }
      }
    }, FORWARD_TIMEOUT_MS);

    pendingForwards.set(jid, {
      text: messageText,
      mediaFiles: [...mediaFiles],
      mediaDescriptor: media?.descriptor || "",
      timestamp: Date.now(),
      timeoutId,
    });

    // Acknowledge
    if (sock && connected) {
      try {
        const desc = media?.path ? `📎 Forwarded ${media.descriptor || "file"}` : `📨 Forwarded message`;
        const ack = `${desc} received. What would you like me to do with it?`;
        const result = await sock.sendMessage(jid, { text: ack });
        if (result?.key.id) echoTracker.track(result.key.id);
      } catch { /* non-fatal */ }
    }
    return;
  }

  // Check if there's a pending forward to combine with this message
  const pending = pendingForwards.get(jid);
  let combinedMessage = messageText;
  const combinedMedia = [...mediaFiles];
  if (pending) {
    clearTimeout(pending.timeoutId);
    pendingForwards.delete(jid);
    console.log(`[watchdog] Combining pending forward with instruction from ${senderName}`);
    const mediaInfo = pending.mediaFiles.length > 0
      ? `\n[Forwarded files: ${pending.mediaFiles.join(", ")}]`
      : "";
    combinedMessage = `[Forwarded message]: ${pending.text}${pending.mediaDescriptor ? " " + pending.mediaDescriptor : ""}${mediaInfo}\n\n[User instruction]: ${messageText}`;
    combinedMedia.push(...pending.mediaFiles);
  }

  // Feed to session manager (merge history from all JIDs for same contact, e.g. LID + phone number)
  const relatedJids = getRelatedJids(jid);
  const formattedHistory = history.formatForContext(jid, relatedJids);

  // Send acknowledgement for new sessions (not follow-ups to active sessions)
  const isNewSession = !sessionManager.hasActiveSession(jid);
  if (isNewSession && sock && connected) {
    try {
      const ack = `✓ New pi session initiated`;
      const result = await sock.sendMessage(jid, { text: ack });
      if (result?.key.id) echoTracker.track(result.key.id);
    } catch {
      // non-fatal
    }
  }

  sessionManager.handleMessage(
    jid,
    entry.name,
    formattedHistory,
    combinedMessage,
    combinedMedia,
  );
}

async function handleCommand(cmd: ReturnType<typeof parseCommand>, jid: string, whitelistName: string): Promise<void> {
  if (!cmd || !sock) return;

  // Log command separately from conversation history
  appendCommandHistory(jid, cmd);

  try {
    let responseText = "";

    switch (cmd.type) {
      case "help":
        responseText = generateHelpText();
        break;

      case "status": {
        const sessionStatus = sessionManager.getSessionStatus(jid);
        if (sessionStatus.status === "none") {
          responseText = "*No active session.* Send a message to start one.";
        } else {
          const stateEmoji = sessionStatus.status === "working" ? "⏳" : sessionStatus.status === "idle" ? "💤" : "💀";
          responseText = `*Session Status*\n${stateEmoji} State: ${sessionStatus.status}`;
          if (sessionStatus.idleMinutes > 0) {
            responseText += ` (${sessionStatus.idleMinutes} min idle)`;
          }
          if (sessionStatus.tmuxSession) {
            responseText += `\nSession: ${sessionStatus.tmuxSession}`;
          }
        }
        break;
      }

      case "resume": {
        const artifacts = discoverArtifacts(jid);
        
        if (cmd.args.length === 0 || cmd.args[0].toLowerCase() === 'list') {
          responseText = generateResumeList(artifacts);
        } else {
          const selected = selectResumeOption(artifacts, cmd.args[0]);
          if (!selected) {
            responseText = `*Error:* Could not find session matching "${cmd.args[0]}"\n\n` + generateResumeList(artifacts);
          } else {
            responseText = `*Resuming session:* ${selected.filename}\n_Please wait while I restore the context..._`;
            
            // Send the response first
            await sock.sendPresenceUpdate("composing", jid);
            const result = await sock.sendMessage(jid, { text: responseText });
            if (result?.key.id) echoTracker.track(result.key.id);
            await sock.sendPresenceUpdate("paused", jid);
            
            // Then spawn the session with the resumed file
            // Pass empty history and message since we're resuming from the file
            sessionManager.handleMessage(
              jid,
              whitelistName,
              "",
              `[Session resumed from ${selected.filename}]`,
              [],
              selected.path
            );
            return; // Early return since we already sent the response
          }
        }
        break;
      }

      case "kill": {
        sessionManager.killSession(jid);
        responseText = "Session killed.";
        break;
      }

      case "omni-limits": {
        try {
          const accounts = await fetchAllQuotas();
          responseText = formatLimits(accounts);
        } catch (e: any) {
          responseText = `*Error fetching limits:* ${e.message}`;
        }
        break;
      }

      case "omni-combos": {
        try {
          const combos = await fetchCombos();
          responseText = formatCombos(combos);
        } catch (e: any) {
          responseText = `*Error fetching combos:* ${e.message}`;
        }
        break;
      }

      default:
        responseText = `*Unknown Command*\nType /help for a list of available commands.`;
        break;
    }

    if (responseText) {
      await sock.sendPresenceUpdate("composing", jid);
      const { markdownToWhatsApp, chunkMessage } = await import("./format.js");
      const { text } = markdownToWhatsApp(responseText);
      const chunks = chunkMessage(text, settings.textChunkLimit);
      
      for (const chunk of chunks) {
        const result = await sock.sendMessage(jid, { text: chunk });
        if (result?.key.id) {
          echoTracker.track(result.key.id);
        }
      }
      await sock.sendPresenceUpdate("paused", jid);
    }
  } catch (err) {
    console.error(`[watchdog] Command handling error for ${jid}:`, err);
    try {
      await sock.sendMessage(jid, { text: `*Error processing command:* ${err instanceof Error ? err.message : String(err)}` });
    } catch {
      // non-fatal
    }
  }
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
