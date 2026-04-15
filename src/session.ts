import { execFileSync, execSync } from "node:child_process";
import { writeFileSync, readFileSync, unlinkSync, mkdirSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { getDataPath, getProjectRoot } from "./config.js";
import { cleanupOldMedia } from "./media.js";
import { getProjectDir, getArtifactsDir } from "./commands.js";
import { getRelatedJids } from "./filter.js";
import type { MessageHistory } from "./history.js";
import type { SessionInfo, Settings } from "./types.js";

export type SendFallbackFn = (jid: string, text: string) => Promise<void>;

function getTimezoneInfo(): { timezone: string; offset: string; description: string } {
  try {
    const configPath = "/home/piuser/pi-whatsapp/config/timezone.json";
    if (existsSync(configPath)) {
      const config = JSON.parse(readFileSync(configPath, "utf-8"));
      // Calculate current offset for this timezone
      const now = new Date();
      const formatter = new Intl.DateTimeFormat("en-GB", {
        timeZone: config.timezone,
        timeZoneName: "shortOffset",
      });
      const parts = formatter.formatToParts(now);
      const offsetPart = parts.find(p => p.type === "timeZoneName")?.value || "+00:00";
      // Convert "GMT+1" to "+01:00" format
      const match = offsetPart.match(/GMT([+-]?\d+)?/);
      let offset = "+00:00";
      if (match && match[1]) {
        const hours = parseInt(match[1]);
        offset = `${hours >= 0 ? "+" : "-"}${String(Math.abs(hours)).padStart(2, "0")}:00`;
      }
      return { timezone: config.timezone, offset, description: config.description || config.timezone };
    }
  } catch {}
  return { timezone: "Europe/London", offset: "+00:00", description: "UK time (default)" };
}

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

    // System prompt: minimal identity only (Kiro ignores system prompt tool instructions)
    const systemPrompt =
      "You are a WhatsApp bot. You respond ONLY via the whatsapp-send tool. " +
      "The user CANNOT see text you output — only messages sent via whatsapp-send.\n" +
      `To reply, call: whatsapp-send with to="${name}" and your response in the message parameter.`;

    // User message: tools + context + the actual WhatsApp message
    // (Kiro respects user message instructions but ignores system prompt)
    const tz = getTimezoneInfo();
    const msgParts: string[] = [];

    msgParts.push(
      `TIMEZONE: ${tz.timezone} (${tz.description}). Current offset: UTC${tz.offset}. ALL dates/times MUST use ${tz.offset} offset.\n\n` +
        "TOOLS AVAILABLE TO YOU:\n" +
        "- Calendar: gccli (installed, run via bash). Two accounts configured:\n" +
        "    Work:   gccli oscar@yulife.com events primary\n" +
        "    Family: gccli oscarharry@gmail.com events family01731583260347462556@group.calendar.google.com\n" +
        `    Create (family, default): gccli oscarharry@gmail.com create family01731583260347462556@group.calendar.google.com --summary 'Title' --start 2026-04-17T15:00:00${tz.offset} --end 2026-04-17T16:00:00${tz.offset}\n` +
        `    Create (work): gccli oscar@yulife.com create primary --summary 'Title' --start 2026-04-17T15:00:00${tz.offset} --end 2026-04-17T16:00:00${tz.offset}\n` +
        "    DEFAULT: Use the family calendar unless the user says 'work calendar'. Use gccli --help for full syntax.\n" +
        "    IMPORTANT: Before creating events, verify day-of-week matches the date by running: date -d YYYY-MM-DD +%A\n" +
        "- Todo lists: use the 'todo' tool. Actions: list, create, update, append, delete, lists.\n" +
        "    Lists: shared (default), shopping, or any custom name. E.g., todo create --title 'Buy milk' --list shopping\n" +
        "- Web research: delegate to 'web-researcher' subagent (has websearch, webfetch, browser tools)\n" +
        "- Research files: ~/research/ (previous findings, INDEX.md)\n" +
        "- Send replies: whatsapp-send tool (to=\"" + name + "\")\n" +
        "- Send files/images: whatsapp-send with document parameter\n\n" +
        "RULES:\n" +
        "- When images are attached, extract text with: tesseract /path/to/image.jpg stdout 2>/dev/null (via bash). This is fast and free. Use the read tool to view images only if you need to see the visual content, not just text.\n" +
        "- EVERY response MUST use whatsapp-send. No exceptions.\n" +
        "- Keep messages concise and mobile-friendly.\n" +
        "- Include clickable links when sharing products, people, or research.\n" +
        "- Use subagents for complex tasks (research, code analysis, planning).\n" +
        "- For web research, delegate to 'web-researcher' subagent. Do NOT curl yourself.\n" +
        "- You HAVE internet access via bash. Do NOT refuse requests.\n" +
        "- Never send code inline — use the document parameter for code files.",
    );

    // History file reference
    if (history) {
      const historyFile = `/tmp/wa-history-${randomUUID()}.txt`;
      writeFileSync(historyFile, history, "utf-8");
      msgParts.push(
        `\nFull conversation history: ${historyFile} (read if you need earlier context)`,
      );
    }

    // Media attachments
    if (mediaFiles.length > 0) {
      msgParts.push(
        "\n[Attached media files]\n" +
          mediaFiles.map((f) => `- ${f}`).join("\n"),
      );
    }

    // Recent conversation context
    if (this.history) {
      const allJids = [jid, ...getRelatedJids(jid)];
      let recent: import("./types.js").HistoryEntry[] = [];
      for (const j of allJids) {
        recent.push(...this.history.get(j, 10));
      }
      recent.sort((a, b) => a.timestamp - b.timestamp);
      const lastFew = recent.slice(-6);
      const prior = lastFew.slice(0, -1);
      const latest = lastFew[lastFew.length - 1];
      const formatEntry = (e: import("./types.js").HistoryEntry) => {
        const time = new Date(e.timestamp).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
        const media = e.mediaPath ? ` (file: ${e.mediaPath})` : "";
        const content = e.type === "text" ? e.text : `[${e.type}]${media}`;
        const truncated = (content || "").length > 200 ? (content || "").slice(0, 200) + "..." : content;
        return `${time} ${e.senderName}: ${truncated}`;
      };
      if (prior.length > 0) {
        msgParts.push("\n[Recent conversation]\n" + prior.map(formatEntry).join("\n"));
      }
    }

    // The actual WhatsApp message — last so it's most prominent
    msgParts.push(`\n[WhatsApp message from ${name} — respond to this]:\n${message}`);

    // Ensure project directory exists
    const projectDir = getProjectDir(jid);
    const artifactsDir = getArtifactsDir(jid);
    if (!existsSync(projectDir)) {
      mkdirSync(projectDir, { recursive: true });
    }
    if (!existsSync(artifactsDir)) {
      mkdirSync(artifactsDir, { recursive: true });
    }

    // Write system prompt (minimal identity) to a temp file
    const contextFile = `/tmp/wa-context-${randomUUID()}.txt`;
    writeFileSync(contextFile, systemPrompt, "utf-8");

    // Write user message (tools + context + WhatsApp message) to a temp file
    const msgFile = `/tmp/wa-msg-${randomUUID()}.txt`;
    writeFileSync(msgFile, msgParts.join("\n"), "utf-8");

    const extensionPath = `${getProjectRoot()}/src/index.ts`;
    const apiPort = this.settings.apiPort;

    // Spawn tmux session (kill any stale one with the same name first)
    try {
      try {
        execSync(`tmux kill-session -t ${tmuxName}`, { stdio: "ignore" });
      } catch {
        // no existing session — fine
      }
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
        `tmux set-environment -t ${tmuxName} PI_WHATSAPP_NAME "${name}"`,
        { stdio: "ignore" },
      );
      execSync(
        `tmux set-environment -t ${tmuxName} PI_WHATSAPP_API_PORT "${apiPort}"`,
        { stdio: "ignore" },
      );

      // Start pi interactively with the extension and context
      // Export env vars inline so pi inherits them (tmux set-environment doesn't propagate to existing shells)
      let piCmd =
        `PI_WHATSAPP_JID="${jid}" PI_WHATSAPP_NAME="${name}" PI_WHATSAPP_API_PORT="${apiPort}" ` +
        `pi -ne ` +
        `--model WhatsApp ` + // priority combo: haiku-4.5 → sonnet-4-6 → gpt-5.4-mini → gemini-3-flash
        `-e ${extensionPath} ` + // pi-whatsapp extension
        `-e ~/.pi/agent/extensions/subagent/index.ts ` + // subagent extension
        `-e ~/.pi/agent/extensions/ripgrep.ts ` +    // ripgrep extension
        `-e ~/.pi/agent/extensions/todos/index.ts ` + // todo list extension
        `--session-dir "${artifactsDir}" ` +
        `--system-prompt @${contextFile} ` +
        `@${msgFile}`;

      if (resumeSessionFile) {
        piCmd += ` --session "${resumeSessionFile}"`;
      }
      
      execSync(`tmux send-keys -t ${tmuxName} '${piCmd.replace(/'/g, "'\\''")}' Enter`, {
        stdio: "ignore",
      });

      // Mark pending response (pi gets the message via -p flag)
      this.pendingResponses.set(jid, Date.now());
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
        content += `[Context — your previous reply for reference only, do NOT re-send or acknowledge it]:\n${truncated}\n\n`;
      }
    }
    content += `[NEW message from ${session.name} — reply to THIS message only]\n${message}`;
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
      // Scrape and send any unsent response before killing
      if (this.pendingResponses.has(jid) && this.sendFallback) {
        const output = this.scrapeLastResponse(session.tmuxSession);
        const errorOutput = !output ? this.scrapeRawError(session.tmuxSession) : null;
        const message = output || (errorOutput ? `⚠️ Session timed out: ${errorOutput}` : "⚠️ Session timed out without a response. Try again.");
        try {
          this.sendFallback(jid, message);
        } catch {
          // non-fatal
        }
        this.pendingResponses.delete(jid);
      }
      this.killSession(jid);
    }, extensions > 0 ? 5 * 60 * 1000 : this.settings.sessionTimeoutMinutes * 60 * 1000);
  }

  hasActiveSession(jid: string): boolean {
    const session = this.sessions.get(jid);
    return !!session && this.isSessionAlive(session.tmuxSession);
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
          // Scrape and send any unsent response before cleaning up
          const deadPending = this.pendingResponses.get(jid);
          if (deadPending && this.sendFallback) {
            const output = this.scrapeLastResponse(session.tmuxSession);
            const errorOutput = !output ? this.scrapeRawError(session.tmuxSession) : null;
            const message = output || (errorOutput ? `⚠️ Session crashed: ${errorOutput}` : "⚠️ Session ended without a response. Try again.");
            console.log(`[session] Fallback sending from dead session: ${session.tmuxSession}`);
            try {
              await this.sendFallback(jid, message);
              console.log(`[session] Fallback send completed for ${session.name}`);
            } catch (err) {
              console.error(`[session] Fallback send failed:`, err);
            }
          }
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

  /** Scrape raw error text from tmux (for crashed sessions) */
  private scrapeRawError(tmuxName: string): string | null {
    try {
      const raw = execSync(
        `tmux capture-pane -t ${tmuxName} -p -S -20`,
        { encoding: "utf-8", timeout: 3000 },
      );
      const lines = raw.split("\n").map(l => l.trim()).filter(l => l.length > 0);
      // Look for error-like lines
      const errorLines = lines.filter(l =>
        l.startsWith("Error:") || l.startsWith("error:") ||
        l.includes("not found") || l.includes("ENOENT") ||
        l.includes("failed") || l.includes("Cannot")
      );
      if (errorLines.length > 0) return errorLines.join(" ").slice(0, 300);
      // Fallback: last non-prompt line
      const lastContent = lines.filter(l => !l.endsWith("$") && !l.includes("piuser@")).pop();
      return lastContent?.slice(0, 300) || null;
    } catch {
      return null;
    }
  }

  /** Scrape pi's last response from the tmux pane */
  private scrapeLastResponse(tmuxName: string): string | null {
    try {
      const raw = execSync(
        `tmux capture-pane -t ${tmuxName} -p -S -300`,
        { encoding: "utf-8", timeout: 3000 },
      );

      const lines = raw.split("\n");

      // 1. Find the start of the current response block
      // We look for the last turn separator (long line of ─)
      let separatorIndex = -1;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].match(/^─{20,}/)) {
          separatorIndex = i;
          break;
        }
      }

      // If no separator found, try to find the last user message marker
      if (separatorIndex === -1) {
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i].startsWith("[WhatsApp message from")) {
            separatorIndex = i;
            break;
          }
        }
      }

      if (separatorIndex === -1) return null;

      // 2. Extract the content from the separator until the end or next prompt
      const contentLines = lines.slice(separatorIndex + 1);
      const cleanedLines: string[] = [];
      let inToolBlock = false;

      for (let line of contentLines) {
        const trimmed = line.trim();
        
        // Skip prompt/status bar lines
        if (trimmed.match(/^↑.*↓.*%.*128k/) || trimmed.match(/^~\//) || trimmed.includes("piuser@")) {
          continue;
        }

        // Skip turn-timing and UI noise
        if (trimmed.match(/^Took \d+(\.\d+)?s/) || trimmed.match(/^\(\d+ earlier lines\.\.\.\)$/)) {
          continue;
        }

        // Detect and skip tool calls and their immediate output blocks
        // This is a bit complex, but we want to skip anything that looks like $ command
        // or the response to a command until we see prose again.
        if (trimmed.startsWith("$ ") || trimmed.startsWith("read ") || trimmed.startsWith("edit ") || trimmed.startsWith("write ")) {
          inToolBlock = true;
          continue;
        }

        // If we see a line that starts with a letter and is likely prose, end tool block
        if (inToolBlock && trimmed.length > 0 && trimmed[0].match(/[A-Za-z]/)) {
          // Check if it's not a common tool error or output line
          if (!trimmed.startsWith("No matches found") && !trimmed.startsWith("Error:")) {
            inToolBlock = false;
          }
        }

        if (inToolBlock) continue;

        // Remove pi's leading space in the terminal output
        cleanedLines.push(line.replace(/^ /, ""));
      }

      const response = cleanedLines.join("\n").trim();

      // Final check: don't send if it's too short or contains common tool markers we missed
      if (response.length < 5) return null;
      if (response.match(/^(\$|read |edit |write |ls |find |rg |cat )/)) return null;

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
