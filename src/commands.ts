import { readdirSync, readFileSync, statSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { getDataPath } from "./config.js";

export interface Command {
  type: "help" | "resume" | "status" | "kill" | "omni-limits" | "omni-combos" | "unknown";
  args: string[];
  raw: string;
}

export interface ResumeOption {
  index: number;
  filename: string;
  path: string;
  modified: Date;
  size: number;
  summary: string;
}

export interface CommandHistoryEntry {
  timestamp: number;
  jid: string;
  command: string;
  commandType: Command["type"];
}

/**
 * Parse a message to detect if it's a command.
 * Commands start with / and are deterministic (0-token parsing).
 */
export function parseCommand(text: string): Command | null {
  const trimmed = text.trim();
  
  // Must start with /
  if (!trimmed.startsWith("/")) return null;
  
  // Extract command and args
  const parts = trimmed.slice(1).split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const args = parts.slice(1);
  
  if (cmd === "help" || cmd === "commands") {
    return { type: "help", args, raw: trimmed };
  }
  
  if (cmd === "resume") {
    return { type: "resume", args, raw: trimmed };
  }

  if (cmd === "status") {
    return { type: "status", args, raw: trimmed };
  }

  if (cmd === "kill") {
    return { type: "kill", args, raw: trimmed };
  }

  // Compound /omni commands
  if (cmd === "omni") {
    const sub = args[0]?.toLowerCase();
    if (sub === "limits" || sub === "quota" || sub === "usage") {
      return { type: "omni-limits", args: args.slice(1), raw: trimmed };
    }
    if (sub === "combos" || sub === "combo") {
      return { type: "omni-combos", args: args.slice(1), raw: trimmed };
    }
    // /omni alone → show help
    return { type: "help", args, raw: trimmed };
  }

  // Unknown command
  return { type: "unknown", args, raw: trimmed };
}

/**
 * Get the project directory for a given JID.
 * Each user gets their own folder: data/projects/<sanitized-jid>/
 */
export function getProjectDir(jid: string): string {
  const sanitized = jid.replace(/[^a-zA-Z0-9]/g, "_");
  return getDataPath("projects", sanitized, "project");
}

export function getArtifactsDir(jid: string): string {
  const sanitized = jid.replace(/[^a-zA-Z0-9]/g, "_");
  return getDataPath("projects", sanitized, "artifacts");
}

/**
 * Get the pi sessions directory path for a given cwd.
 * Pi stores sessions at ~/.pi/agent/sessions/--<cwd-with-slashes-as-dashes>--/
 */
function getPiSessionsDir(cwd: string): string {
  // Pi converts /home/piuser/foo → --home-piuser-foo--
  const escaped = cwd.replace(/^\//, "").replace(/\//g, "-");
  return join(homedir(), ".pi", "agent", "sessions", `--${escaped}--`);
}

/**
 * Extract a human-readable summary from a pi session .jsonl file.
 * Reads the first WhatsApp user message, or falls back to the date.
 */
function extractSessionSummary(filePath: string): string {
  try {
    const raw = readFileSync(filePath, "utf-8");
    const lines = raw.split("\n").slice(0, 50); // only scan first 50 lines
    for (const line of lines) {
      if (!line.trim()) continue;
      const d = JSON.parse(line);
      if (d.type === "message" && d.message?.role === "user") {
        let text = "";
        const content = d.message.content;
        if (Array.isArray(content)) {
          for (const c of content) {
            if (c.type === "text") { text += c.text; break; }
          }
        } else if (typeof content === "string") {
          text = content;
        }
        // Extract actual WhatsApp message from wrapper
        const waMatch = text.match(/\[WhatsApp message from .*?\]:\s*(.+)/s);
        const msg = waMatch ? waMatch[1].trim() : text.trim();
        // Skip markers and commands
        if (msg && !msg.startsWith("[Current message") && !msg.startsWith("/")) {
          return msg.length > 60 ? msg.slice(0, 57) + "..." : msg;
        }
      }
    }
  } catch {}
  // Fallback: extract date from filename (e.g., 2026-04-12T17-07-29)
  const dateMatch = filePath.match(/(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})/);
  if (dateMatch) {
    return `Session ${dateMatch[1]} ${dateMatch[2]}:${dateMatch[3]}`;
  }
  return "Session";
}

/**
 * Scan a directory for .jsonl files and return as ResumeOptions.
 */
function scanForJsonl(dir: string): ResumeOption[] {
  if (!existsSync(dir)) return [];
  try {
    const files = readdirSync(dir).filter(f => f.endsWith(".jsonl"));
    return files.map((filename, index) => {
      const filePath = join(dir, filename);
      const stats = statSync(filePath);
      const summary = extractSessionSummary(filePath);
      return { index: index + 1, filename, path: filePath, modified: stats.mtime, size: stats.size, summary };
    });
  } catch {
    return [];
  }
}

/**
 * Discover .jsonl session files for a user.
 * Checks both the configured artifacts dir and pi's default session storage.
 * Returns sorted by modification time (newest first).
 */
export function discoverArtifacts(jid: string): ResumeOption[] {
  const artifactsDir = getArtifactsDir(jid);
  const projectDir = getProjectDir(jid);

  // Scan all possible session locations
  const dirs = new Set<string>();
  dirs.add(artifactsDir);
  dirs.add(getPiSessionsDir(projectDir));                    // per-user project dir
  dirs.add(getPiSessionsDir("/home/piuser/pi-whatsapp"));    // legacy cwd

  // Also scan all session dirs — catch any we missed
  const sessionsRoot = join(homedir(), ".pi", "agent", "sessions");
  if (existsSync(sessionsRoot)) {
    try {
      for (const d of readdirSync(sessionsRoot)) {
        dirs.add(join(sessionsRoot, d));
      }
    } catch {}
  }

  const allOptions: ResumeOption[] = [];
  for (const dir of dirs) {
    allOptions.push(...scanForJsonl(dir));
  }

  // Deduplicate by filename
  const seen = new Set<string>();
  const deduped = allOptions.filter(opt => {
    if (seen.has(opt.filename)) return false;
    seen.add(opt.filename);
    return true;
  });

  // Sort by modification time, newest first
  deduped.sort((a, b) => b.modified.getTime() - a.modified.getTime());

  // Re-index
  deduped.forEach((opt, idx) => { opt.index = idx + 1; });

  return deduped;
}

/**
 * Generate help text for available commands.
 */
export function generateHelpText(): string {
  return `*Available Commands*

/help — Show this help message
/status — Check if the agent is working or idle
/kill — Kill the active session

/resume — List sessions you can resume
/resume <number> — Resume a session by number
/resume <filename> — Resume by filename

/omni limits — Live provider usage quotas
/omni combos — Show OmniRoute combo list

*Examples:*
/status
/omni limits
/resume 1`;
}

/**
 * Generate resume list text showing available artifacts.
 */
export function generateResumeList(options: ResumeOption[]): string {
  if (options.length === 0) {
    return "No session files found. Start a conversation to create your first session!";
  }
  
  const lines = ["*Available Sessions:*\n"];

  for (const opt of options) {
    const date = opt.modified.toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
    });
    const time = opt.modified.toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });

    lines.push(`*${opt.index}.* ${opt.summary}`);
    lines.push(`   _${date} ${time}_`);
  }

  lines.push("\n`/resume <number>` to resume");
  
  return lines.join("\n");
}

/**
 * Select a resume option by number or filename.
 */
export function selectResumeOption(
  options: ResumeOption[],
  selector: string,
): ResumeOption | null {
  // Try as number first
  const num = parseInt(selector, 10);
  if (!isNaN(num) && num >= 1 && num <= options.length) {
    return options[num - 1];
  }
  
  // Try as filename
  const byFilename = options.find(
    opt => opt.filename.toLowerCase() === selector.toLowerCase(),
  );
  if (byFilename) return byFilename;
  
  return null;
}

export function appendCommandHistory(jid: string, command: Command): void {
  const sanitized = jid.replace(/[^a-zA-Z0-9]/g, "_");
  const dir = getDataPath("projects", sanitized, "commands");
  mkdirSync(dir, { recursive: true });

  const path = join(dir, "history.jsonl");

  const entry: CommandHistoryEntry = {
    timestamp: Date.now(),
    jid,
    command: command.raw,
    commandType: command.type,
  };

  appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf-8");
}
