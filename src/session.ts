import { execFileSync, execSync } from "node:child_process";
import { writeFileSync, unlinkSync, mkdirSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { getDataPath, getProjectRoot } from "./config.js";
import { cleanupOldMedia } from "./media.js";
import { getProjectDir, getArtifactsDir } from "./commands.js";
import type { MessageHistory } from "./history.js";
import type { SessionInfo, Settings } from "./types.js";

export type SendFallbackFn = (jid: string, text: string) => Promise<void>;

export class SessionManager {
  private sessions = new Map<string, SessionInfo>();
  private settings: Settings;
  private history: MessageHistory | null = null;
  private sendFallback: SendFallbackFn | null = null;
  private pendingResponses = new Map<string, number>(); // jid → timestamp when message was fed

  constructor(settings: Settings) {
    this.settings = settings;
  }

  setHistory(history: MessageHistory): void {
    this.history = history;
  }

  setSendFallback(fn: SendFallbackFn): void {
    this.sendFallback = fn;
  }

  handleMessage(
    jid: string,
    whitelistName: string,
    formattedHistory: string,
    currentMessage: string,
    mediaFiles: string[],
    resumeSessionFile?: string,
  ): void {
    const existing = this.sessions.get(jid);

    if (resumeSessionFile && existing && this.isSessionAlive(existing.tmuxSession)) {
      this.killSession(jid);
    }

    const active = this.sessions.get(jid);
    if (active && this.isSessionAlive(active.tmuxSession)) {
      this.feedMessage(active, currentMessage, mediaFiles);
      this.resetIdleTimer(jid);
    } else {
      // Clean up stale entry if session died
      if (active) this.sessions.delete(jid);
      this.spawnSession(
        jid,
        whitelistName,
        formattedHistory,
        currentMessage,
        mediaFiles,
        resumeSessionFile,
      );
    }
  }

  private spawnSession(
    jid: string,
    name: string,
    history: string,
    message: string,
    mediaFiles: string[],
    resumeSessionFile?: string,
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

    contextParts.push(
      "\n[CRITICAL INSTRUCTIONS — YOU MUST FOLLOW THESE]\n" +
        "You are responding to a WhatsApp message. Your ONLY way to communicate is the whatsapp-send tool.\n" +
        "The user CANNOT see any text you output. They can ONLY see messages sent via whatsapp-send.\n" +
        "If you do not call whatsapp-send, the user receives NOTHING.\n\n" +
        `To reply, call: whatsapp-send with to="${name}" and your response in the message parameter.\n\n` +
        "Rules:\n" +
        "- EVERY response MUST end with a whatsapp-send tool call. No exceptions.\n" +
        "- Keep messages concise and mobile-friendly.\n" +
        "- Never send code inline — use the document parameter for code files.\n" +
        "- You can message any whitelisted contact using whatsapp-send.\n" +
        "- You HAVE internet access. You can use bash with curl to fetch web pages, search Google, or access any public URL.\n" +
        "- You have full tool access: bash, read, write, edit, grep, and all pi tools.\n" +
        "- Do NOT refuse requests by saying you can't access the internet — you can.",
    );

    // Ensure project directory exists
    const projectDir = getProjectDir(jid);
    const artifactsDir = getArtifactsDir(jid);
    if (!existsSync(projectDir)) {
      mkdirSync(projectDir, { recursive: true });
    }
    if (!existsSync(artifactsDir)) {
      mkdirSync(artifactsDir, { recursive: true });
    }

    // Write context to a temp file
    const contextFile = `/tmp/wa-context-${randomUUID()}.txt`;
    writeFileSync(contextFile, contextParts.join("\n"), "utf-8");

    // Write the initial message to a temp file — will be passed as pi's initial prompt via -p
    const msgFile = `/tmp/wa-msg-${randomUUID()}.txt`;
    writeFileSync(msgFile, `[WhatsApp message from ${name}]: ${message}`, "utf-8");

    const extensionPath = `${getProjectRoot()}/src/index.ts`;
    const apiPort = this.settings.apiPort;

    // Spawn tmux session
    try {
      execSync(
        `cd "${projectDir}" && tmux new-session -d -s ${tmuxName} -x 200 -y 50`,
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

      // Start pi interactively with the extension and context
      let piCmd =
        `pi -e ${extensionPath} ` +
        `--session-dir "${artifactsDir}" ` +
        `--append-system-prompt @${contextFile}`;
        
      if (resumeSessionFile) {
        piCmd += ` --session "${resumeSessionFile}"`;
      }
      
      execSync(`tmux send-keys -t ${tmuxName} '${piCmd.replace(/'/g, "'\\''")}' Enter`, {
        stdio: "ignore",
      });

      // Wait for pi to initialize, then feed the first message
      setTimeout(() => {
        this.feedMessage(
          { name, jid, tmuxSession: tmuxName, lastActivity: Date.now(), idleTimer: null },
          message,
          mediaFiles,
        );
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

  private async feedMessage(
    session: SessionInfo,
    message: string,
    mediaFiles: string[],
  ): Promise<void> {
    // Include last bot reply for context reinforcement (prevents models from re-asking questions)
    let content = "";
    if (this.history) {
      const recent = this.history.get(session.jid, 5);
      const lastBotMsg = [...recent].reverse().find(e => e.sender === "bot");
      if (lastBotMsg) {
        const truncated = lastBotMsg.text.length > 500
          ? lastBotMsg.text.slice(0, 500) + "..."
          : lastBotMsg.text;
        content += `[Your last reply to the user]:\n${truncated}\n\n`;
      }
    }
    content += `[Current message — respond to this]\n[WhatsApp message from ${session.name}]: ${message}`;
    if (mediaFiles.length > 0) {
      content +=
        "\n\n[Attached media files]\n" +
        mediaFiles.map((f) => `- ${f}`).join("\n");
    }

    // Write to a temp file, load into tmux buffer, paste into pi's prompt, then press Enter
    const msgFile = `/tmp/wa-msg-${randomUUID()}.txt`;
    writeFileSync(msgFile, content, "utf-8");

    try {
      execSync(`tmux load-buffer -b wamsg ${msgFile}`, { stdio: "ignore" });
      execSync(`tmux paste-buffer -b wamsg -t ${session.tmuxSession}`, { stdio: "ignore" });
      execSync(`tmux send-keys -t ${session.tmuxSession} Enter`, { stdio: "ignore" });

      // Verify delivery — check if message text appeared in pi's pane
      const delivered = await this.verifyDelivery(session.tmuxSession, message);
      if (!delivered) {
        console.log(`[session] Paste delivery failed for ${session.tmuxSession}, retrying with send-keys`);
        // Retry: escape the message and send via send-keys character by character
        const escaped = message
          .replace(/\\/g, "\\\\")
          .replace(/'/g, "'\\''")
          .replace(/\n/g, " ");
        const short = escaped.length > 200 ? escaped.slice(0, 200) : escaped;
        execSync(`tmux send-keys -t ${session.tmuxSession} '${short}' Enter`, { stdio: "ignore" });
      }

      session.lastActivity = Date.now();
      this.pendingResponses.set(session.jid, Date.now());
      console.log(
        `[session] Fed message to ${session.tmuxSession} (verified: ${delivered})`,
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

  private resetIdleTimer(jid: string, extensions = 0): void {
    const session = this.sessions.get(jid);
    if (!session) return;

    if (session.idleTimer) clearTimeout(session.idleTimer);
    const MAX_EXTENSIONS = 3;

    session.idleTimer = setTimeout(() => {
      const timeSinceActivity = Date.now() - session.lastActivity;

      // If a new message arrived recently (within timeout window), reset fully
      if (timeSinceActivity < this.settings.sessionTimeoutMinutes * 60 * 1000 * 0.9) {
        console.log(`[session] Activity detected for ${session.tmuxSession} — resetting timer`);
        this.resetIdleTimer(jid, 0);
        return;
      }

      if (this.isPiBusy(session.tmuxSession) && extensions < MAX_EXTENSIONS) {
        console.log(
          `[session] Idle timeout for ${session.tmuxSession} but pi is busy — extending 5 min (${extensions + 1}/${MAX_EXTENSIONS})`,
        );
        this.resetIdleTimer(jid, extensions + 1);
        return;
      }

      if (extensions >= MAX_EXTENSIONS) {
        console.log(`[session] Max extensions reached for ${session.tmuxSession} — killing`);
      } else {
        console.log(
          `[session] Idle timeout for ${session.tmuxSession} (${this.settings.sessionTimeoutMinutes} min)`,
        );
      }
      this.killSession(jid);
    }, extensions > 0 ? 5 * 60 * 1000 : this.settings.sessionTimeoutMinutes * 60 * 1000);
  }

  private isSessionAlive(tmuxName: string): boolean {
    try {
      execSync(`tmux has-session -t ${tmuxName}`, { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }

  /** Check if pi is mid-response by looking at the tmux pane — if the last line isn't a prompt, pi is busy */
  private isPiBusy(tmuxName: string): boolean {
    try {
      const output = execSync(
        `tmux capture-pane -t ${tmuxName} -p | tail -5`,
        { encoding: "utf-8", timeout: 3000 },
      );
      // If the pane ends with a bash prompt or pi prompt, it's idle
      // If it ends with pi output or a spinner, it's busy
      const lastLines = output.trim();
      if (lastLines.endsWith("$") || lastLines.endsWith(">")) return false;
      if (lastLines.includes("piuser@")) return false;
      return true;
    } catch {
      return false;
    }
  }

  /** Verify that a message was delivered to pi's prompt by checking the tmux pane */
  private async verifyDelivery(tmuxName: string, expectedText: string): Promise<boolean> {
    // Wait for the paste to render
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const output = execSync(
        `tmux capture-pane -t ${tmuxName} -p | tail -15`,
        { encoding: "utf-8", timeout: 3000 },
      );
      // Check if a significant substring of the message appears in the pane
      const needle = expectedText.slice(0, 50).trim();
      return output.includes(needle);
    } catch {
      return false;
    }
  }

  /** Mark that whatsapp-send was called for a conversation (called by API on /send) */
  markResponseSent(jid: string): void {
    this.pendingResponses.delete(jid);
  }

  /** Periodic cleanup + fallback send for responses the model didn't send via tool */
  startHealthCheck(): void {
    setInterval(async () => {
      for (const [jid, session] of this.sessions) {
        if (!this.isSessionAlive(session.tmuxSession)) {
          console.log(`[session] Dead session detected: ${session.tmuxSession} — cleaning up`);
          if (session.idleTimer) clearTimeout(session.idleTimer);
          this.sessions.delete(jid);
          this.pendingResponses.delete(jid);
          continue;
        }

        // Check for unsent responses — if pi is idle and we have a pending response
        const pendingSince = this.pendingResponses.get(jid);
        if (pendingSince && !this.isPiBusy(session.tmuxSession)) {
          // Pi finished but didn't call whatsapp-send — scrape the output and send it
          const elapsed = Date.now() - pendingSince;
          if (elapsed > 10_000) {
            // Give pi at least 10s to potentially call the tool
            console.log(`[session] Pi finished without calling whatsapp-send for ${session.name} — auto-sending`);
            const output = this.scrapeLastResponse(session.tmuxSession);
            if (output && this.sendFallback) {
              try {
                await this.sendFallback(jid, output);
                console.log(`[session] Fallback send completed for ${session.name}`);
              } catch (err) {
                console.error(`[session] Fallback send failed:`, err);
              }
            }
            this.pendingResponses.delete(jid);
          }
        }
      }
    }, 5_000); // Check every 5 seconds
  }

  /** Scrape pi's last response from the tmux pane */
  private scrapeLastResponse(tmuxName: string): string | null {
    try {
      const raw = execSync(
        `tmux capture-pane -t ${tmuxName} -p -S -200`,
        { encoding: "utf-8", timeout: 3000 },
      );

      const lines = raw.split("\n");

      // Find the last user message marker and extract everything after it until the prompt
      let responseStart = -1;
      let responseEnd = lines.length;

      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        // Detect pi's prompt line (status bar or empty prompt)
        if (line.startsWith("~/") || line.match(/^↑.*↓.*%.*128k/)) {
          responseEnd = i;
        }
        // Detect the response start (after tool output or the user message)
        if (line.startsWith("[WhatsApp message from") || line.startsWith("WhatsApp Send")) {
          responseStart = i + 1;
          break;
        }
      }

      if (responseStart < 0) {
        // Fallback: take everything between the last two separator lines
        const seps: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].match(/^─{20,}/)) seps.push(i);
        }
        if (seps.length >= 2) {
          responseStart = seps[seps.length - 2] + 1;
          responseEnd = seps[seps.length - 1];
        }
      }

      if (responseStart < 0) return null;

      const response = lines
        .slice(responseStart, responseEnd)
        .map((l) => l.replace(/^ /, "")) // pi adds leading space
        .join("\n")
        .trim();

      // Skip if it's too short or looks like a tool call/error
      if (response.length < 5) return null;
      if (response.startsWith("$") || response.startsWith("read ")) return null;

      return response;
    } catch {
      return null;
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

  getActiveSessions(): Array<{
    name: string;
    jid: string;
    tmuxSession: string;
    idleMinutes: number;
    alive: boolean;
    status: "working" | "idle" | "dead";
  }> {
    return Array.from(this.sessions.values()).map((s) => {
      const alive = this.isSessionAlive(s.tmuxSession);
      let status: "working" | "idle" | "dead" = "dead";
      if (alive) {
        status = this.isPiBusy(s.tmuxSession) ? "working" : "idle";
      }
      return {
        name: s.name,
        jid: s.jid,
        tmuxSession: s.tmuxSession,
        idleMinutes: Math.round((Date.now() - s.lastActivity) / 60000),
        alive,
        status,
      };
    });
  }

  getSessionStatus(jid: string): {
    status: "working" | "idle" | "dead" | "none";
    idleMinutes: number;
    tmuxSession: string | null;
  } {
    const session = this.sessions.get(jid);
    if (!session) return { status: "none", idleMinutes: 0, tmuxSession: null };
    const alive = this.isSessionAlive(session.tmuxSession);
    if (!alive) return { status: "dead", idleMinutes: 0, tmuxSession: session.tmuxSession };
    const busy = this.isPiBusy(session.tmuxSession);
    return {
      status: busy ? "working" : "idle",
      idleMinutes: Math.round((Date.now() - session.lastActivity) / 60000),
      tmuxSession: session.tmuxSession,
    };
  }

  killAll(): void {
    for (const jid of this.sessions.keys()) {
      this.killSession(jid);
    }
  }
}
