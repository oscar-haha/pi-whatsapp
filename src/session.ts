import { execFileSync, execSync } from "node:child_process";
import { writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { getDataPath, getProjectRoot } from "./config.js";
import { cleanupOldMedia } from "./media.js";
import type { SessionInfo, Settings } from "./types.js";

export class SessionManager {
  private sessions = new Map<string, SessionInfo>();
  private settings: Settings;

  constructor(settings: Settings) {
    this.settings = settings;
  }

  handleMessage(
    jid: string,
    whitelistName: string,
    formattedHistory: string,
    currentMessage: string,
    mediaFiles: string[],
  ): void {
    const existing = this.sessions.get(jid);

    if (existing && this.isSessionAlive(existing.tmuxSession)) {
      this.feedMessage(existing, currentMessage, mediaFiles);
      this.resetIdleTimer(jid);
    } else {
      // Clean up stale entry if session died
      if (existing) this.sessions.delete(jid);
      this.spawnSession(
        jid,
        whitelistName,
        formattedHistory,
        currentMessage,
        mediaFiles,
      );
    }
  }

  private spawnSession(
    jid: string,
    name: string,
    history: string,
    message: string,
    mediaFiles: string[],
  ): void {
    const tmuxName = this.sanitizeTmuxName(name);

    // Build the context file that pi will receive
    const contextParts: string[] = [];

    if (history) {
      contextParts.push(history);
    }

    if (mediaFiles.length > 0) {
      contextParts.push(
        "\n[Attached media files]\n" +
          mediaFiles.map((f) => `- ${f}`).join("\n"),
      );
    }

    contextParts.push(`\n[Current message — respond to this]\n${message}`);

    contextParts.push(
      "\n[Instructions]\n" +
        "You are responding via WhatsApp. Use the whatsapp-send tool to reply. " +
        `The conversation is with: ${name} (${jid}). ` +
        "Keep responses concise and mobile-friendly. " +
        "Never send code inline — attach as .txt documents using the document parameter. " +
        "You can message any whitelisted contact using whatsapp-send.",
    );

    // Write context to a temp file
    const contextFile = `/tmp/wa-context-${randomUUID()}.txt`;
    writeFileSync(contextFile, contextParts.join("\n"), "utf-8");

    // Write the initial message to a temp file for @file input
    const msgFile = `/tmp/wa-msg-${randomUUID()}.txt`;
    writeFileSync(msgFile, message, "utf-8");

    const extensionPath = `${getProjectRoot()}/src/index.ts`;
    const apiPort = this.settings.apiPort;

    // Spawn tmux session
    try {
      execSync(
        `tmux new-session -d -s ${tmuxName} -x 200 -y 50`,
        { stdio: "ignore" },
      );

      // Set environment variables in the tmux session
      execSync(
        `tmux set-environment -t ${tmuxName} PI_WHATSAPP_JID "${jid}"`,
        { stdio: "ignore" },
      );
      execSync(
        `tmux set-environment -t ${tmuxName} PI_WHATSAPP_API_PORT "${apiPort}"`,
        { stdio: "ignore" },
      );

      // Start pi with the extension and context
      const piCmd =
        `pi -e ${extensionPath} ` +
        `--append-system-prompt @${contextFile}`;
      execSync(`tmux send-keys -t ${tmuxName} '${piCmd.replace(/'/g, "'\\''")}' Enter`, {
        stdio: "ignore",
      });

      // Brief pause for pi to start, then send the actual message
      setTimeout(() => {
        try {
          execSync(
            `tmux send-keys -t ${tmuxName} '@${msgFile}' Enter`,
            { stdio: "ignore" },
          );
        } catch (err) {
          console.error(`[session] Failed to send initial message to ${tmuxName}:`, err);
        }
      }, 3000);
    } catch (err) {
      console.error(`[session] Failed to spawn tmux session ${tmuxName}:`, err);
      return;
    }

    const session: SessionInfo = {
      name,
      jid,
      tmuxSession: tmuxName,
      lastActivity: Date.now(),
      idleTimer: null,
    };

    this.sessions.set(jid, session);
    this.resetIdleTimer(jid);

    console.log(`[session] Spawned tmux session: ${tmuxName} for ${name}`);
  }

  private feedMessage(
    session: SessionInfo,
    message: string,
    mediaFiles: string[],
  ): void {
    // Write message to temp file to avoid escaping issues
    const msgFile = `/tmp/wa-msg-${randomUUID()}.txt`;
    let content = message;
    if (mediaFiles.length > 0) {
      content +=
        "\n\n[Attached media files]\n" +
        mediaFiles.map((f) => `- ${f}`).join("\n");
    }
    writeFileSync(msgFile, content, "utf-8");

    try {
      execSync(
        `tmux send-keys -t ${session.tmuxSession} '@${msgFile}' Enter`,
        { stdio: "ignore" },
      );
      session.lastActivity = Date.now();
      console.log(
        `[session] Fed message to ${session.tmuxSession}`,
      );
    } catch (err) {
      console.error(
        `[session] Failed to feed message to ${session.tmuxSession}:`,
        err,
      );
    }
  }

  killSession(jid: string): void {
    const session = this.sessions.get(jid);
    if (!session) return;

    if (session.idleTimer) clearTimeout(session.idleTimer);

    try {
      execSync(`tmux kill-session -t ${session.tmuxSession}`, {
        stdio: "ignore",
      });
    } catch {
      // session may already be dead
    }

    this.sessions.delete(jid);
    console.log(`[session] Killed tmux session: ${session.tmuxSession}`);
  }

  private resetIdleTimer(jid: string): void {
    const session = this.sessions.get(jid);
    if (!session) return;

    if (session.idleTimer) clearTimeout(session.idleTimer);

    session.idleTimer = setTimeout(() => {
      console.log(
        `[session] Idle timeout for ${session.tmuxSession} (${this.settings.sessionTimeoutMinutes} min)`,
      );
      this.killSession(jid);
    }, this.settings.sessionTimeoutMinutes * 60 * 1000);
  }

  private isSessionAlive(tmuxName: string): boolean {
    try {
      execSync(`tmux has-session -t ${tmuxName}`, { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }

  private sanitizeTmuxName(name: string): string {
    return (
      "wa-" +
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
    );
  }

  getActiveSessions(): SessionInfo[] {
    return Array.from(this.sessions.values());
  }

  killAll(): void {
    for (const jid of this.sessions.keys()) {
      this.killSession(jid);
    }
  }
}
