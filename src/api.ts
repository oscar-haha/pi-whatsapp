import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { WASocket } from "baileys";
import type { MessageHistory } from "./history.js";
import type { SessionManager } from "./session.js";
import { resolveRecipient } from "./filter.js";
import { markdownToWhatsApp, chunkMessage } from "./format.js";
import { prepareOutboundDocument } from "./media.js";
import { EchoTracker } from "./echo.js";
import type { Settings } from "./types.js";

interface ApiDependencies {
  getSocket: () => WASocket | null;
  history: MessageHistory;
  sessionManager: SessionManager;
  echoTracker: EchoTracker;
  settings: Settings;
  isConnected: () => boolean;
  startTime: number;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function parsePath(url: string): { path: string; params: URLSearchParams } {
  const parsed = new URL(url, "http://localhost");
  return { path: parsed.pathname, params: parsed.searchParams };
}

export function createApiServer(deps: ApiDependencies) {
  const server = createServer(async (req, res) => {
    const { path, params } = parsePath(req.url || "/");
    const method = req.method?.toUpperCase();

    try {
      // GET /health
      if (method === "GET" && path === "/health") {
        json(res, 200, {
          connected: deps.isConnected(),
          uptime: Math.round((Date.now() - deps.startTime) / 1000),
        });
        return;
      }

      // GET /sessions
      if (method === "GET" && path === "/sessions") {
        json(res, 200, { sessions: deps.sessionManager.getActiveSessions() });
        return;
      }

      // GET /sessions/:jid/status
      if (method === "GET" && path.startsWith("/sessions/") && path.endsWith("/status")) {
        const jid = decodeURIComponent(path.slice("/sessions/".length, -"/status".length));
        json(res, 200, deps.sessionManager.getSessionStatus(jid));
        return;
      }

      // POST /sessions/kill
      if (method === "POST" && path === "/sessions/kill") {
        const body = JSON.parse(await readBody(req));
        deps.sessionManager.killSession(body.jid);
        json(res, 200, { ok: true });
        return;
      }

      // POST /resolve
      if (method === "POST" && path === "/resolve") {
        const body = JSON.parse(await readBody(req));
        const result = resolveRecipient(body.name);
        if (!result) {
          json(res, 404, { error: `Recipient not found: ${body.name}` });
          return;
        }
        json(res, 200, result);
        return;
      }

      // GET /history/:jid
      if (method === "GET" && path.startsWith("/history/")) {
        const jid = decodeURIComponent(path.slice("/history/".length));
        const count = parseInt(params.get("count") || "10", 10);
        const messages = deps.history.get(jid, count);
        json(res, 200, { messages });
        return;
      }

      // POST /send
      if (method === "POST" && path === "/send") {
        const sock = deps.getSocket();
        if (!sock || !deps.isConnected()) {
          json(res, 503, { error: "WhatsApp not connected" });
          return;
        }

        const body = JSON.parse(await readBody(req));
        const { to, message, document: docPath } = body as {
          to: string;
          message: string;
          document?: string;
        };

        // Resolve recipient
        const recipient = resolveRecipient(to);
        if (!recipient) {
          json(res, 404, { error: `Recipient not found: ${to}` });
          return;
        }

        const sentIds: string[] = [];

        // Send typing indicator
        try {
          await sock.sendPresenceUpdate("composing", recipient.jid);
        } catch {
          // non-fatal
        }

        // Send file attachment if provided (auto-detects image vs document)
        if (docPath) {
          const doc = prepareOutboundDocument(docPath);
          const isImage = doc.mimetype.startsWith("image/");

          let result;
          if (isImage) {
            result = await sock.sendMessage(recipient.jid, {
              image: doc.buffer,
              mimetype: doc.mimetype,
              caption: message || undefined,
            });
          } else {
            result = await sock.sendMessage(recipient.jid, {
              document: doc.buffer,
              mimetype: doc.mimetype,
              fileName: doc.fileName,
            });
          }
          if (result?.key.id) {
            deps.echoTracker.track(result.key.id);
            sentIds.push(result.key.id);
          }
          // If image was sent with caption, skip sending message as separate text
          if (isImage && message) {
            // Caption already included with image — clear message to avoid double-send
            json(res, 200, { ok: true, messageIds: sentIds });
            deps.sessionManager.markResponseSent(recipient.jid);
            if (message) {
              deps.history.push(recipient.jid, {
                id: sentIds[0] || `bot-${Date.now()}`,
                jid: recipient.jid, sender: "bot", senderName: "Bot",
                timestamp: Date.now(), type: "text", text: message,
              });
            }
            return;
          }
        }

        // Convert and chunk text message
        if (message) {
          const { text, codeAttachments } = markdownToWhatsApp(message);
          const chunks = chunkMessage(text, deps.settings.textChunkLimit);

          for (let i = 0; i < chunks.length; i++) {
            let result;
            // Retry logic for group sends — Baileys sometimes needs multiple attempts to establish Signal sessions
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                result = await sock.sendMessage(recipient.jid, {
                  text: chunks[i],
                });
                break;
              } catch (err: any) {
                if (attempt < 2 && err?.message?.includes("No sessions")) {
                  // Force group metadata refresh and retry
                  if (recipient.jid.endsWith("@g.us")) {
                    try { await sock.groupMetadata(recipient.jid); } catch {}
                  }
                  await new Promise(r => setTimeout(r, 2000));
                  continue;
                }
                throw err;
              }
            }
            if (result?.key.id) {
              deps.echoTracker.track(result.key.id);
              sentIds.push(result.key.id);
            }

            // Small delay between chunks
            if (i < chunks.length - 1) {
              await new Promise((r) => setTimeout(r, 500));
            }
          }

          // Send code attachments as .txt documents
          for (const attach of codeAttachments) {
            const buf = Buffer.from(attach.content, "utf-8");
            const result = await sock.sendMessage(recipient.jid, {
              document: buf,
              mimetype: "text/plain",
              fileName: attach.filename,
            });
            if (result?.key.id) {
              deps.echoTracker.track(result.key.id);
              sentIds.push(result.key.id);
            }
          }
        }

        // Stop typing indicator
        try {
          await sock.sendPresenceUpdate("paused", recipient.jid);
        } catch {
          // non-fatal
        }

        // Mark that a response was sent so the fallback doesn't double-send
        deps.sessionManager.markResponseSent(recipient.jid);

        // Record bot reply in history so follow-up context includes it
        if (message) {
          deps.history.push(recipient.jid, {
            id: sentIds[0] || `bot-${Date.now()}`,
            jid: recipient.jid,
            sender: "bot",
            senderName: "Bot",
            timestamp: Date.now(),
            type: "text",
            text: message,
          });
        }

        json(res, 200, { ok: true, messageIds: sentIds });
        return;
      }

      json(res, 404, { error: "Not found" });
    } catch (err) {
      console.error("[api] Error handling request:", err);
      json(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return server;
}
