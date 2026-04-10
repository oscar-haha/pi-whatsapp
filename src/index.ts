import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { WatchdogClient } from "./api-client.js";
import { registerSendTool } from "./tools/send.js";
import { registerReadTool } from "./tools/read.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");

function spawnWatchdog(port: number): void {
  const watchdogScript = resolve(__dirname, "watchdog.ts");
  if (!existsSync(watchdogScript)) {
    console.error("[pi-whatsapp] watchdog.ts not found at", watchdogScript);
    return;
  }

  const child = spawn("npx", ["tsx", watchdogScript], {
    cwd: PROJECT_ROOT,
    stdio: "ignore",
    detached: true,
    env: { ...process.env, PI_WHATSAPP_API_PORT: String(port) },
  });

  // Detach so it outlives this pi session
  child.unref();
  console.log(`[pi-whatsapp] Watchdog spawned (PID: ${child.pid})`);
}

export default function (pi: any) {
  const port = parseInt(process.env.PI_WHATSAPP_API_PORT || "7890", 10);
  const client = new WatchdogClient(port);

  registerSendTool(pi, client);
  registerReadTool(pi, client);

  pi.on("session_start", async (_event: any, ctx: any) => {
    // Check if watchdog is already running
    let running = false;
    try {
      const health = await client.health();
      running = true;
      if (ctx.hasUI) {
        ctx.ui.setStatus(
          "whatsapp",
          health.connected ? "WhatsApp ✓" : "WhatsApp ✗",
        );
      }
    } catch {
      // Watchdog not running — start it
    }

    if (!running) {
      spawnWatchdog(port);

      // Wait briefly for it to come up, then check status
      await new Promise((r) => setTimeout(r, 3000));
      try {
        const health = await client.health();
        if (ctx.hasUI) {
          ctx.ui.setStatus(
            "whatsapp",
            health.connected ? "WhatsApp ✓" : "WhatsApp ✗ (starting...)",
          );
          ctx.ui.notify("WhatsApp watchdog started", "info");
        }
      } catch {
        if (ctx.hasUI) {
          ctx.ui.setStatus("whatsapp", "WhatsApp ✗ (watchdog failed to start)");
          ctx.ui.notify(
            "WhatsApp watchdog failed to start. Check logs at data/watchdog.log",
            "warning",
          );
        }
      }
    }
  });
}
