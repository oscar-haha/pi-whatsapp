import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Settings } from "./types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");

let settings: Settings | null = null;

export function getProjectRoot(): string {
  return PROJECT_ROOT;
}

export function getSettings(): Settings {
  if (!settings) {
    const raw = readFileSync(
      resolve(PROJECT_ROOT, "config", "settings.json"),
      "utf-8",
    );
    settings = JSON.parse(raw) as Settings;
  }
  return settings;
}

export function getConfigPath(filename: string): string {
  return resolve(PROJECT_ROOT, "config", filename);
}

export function getDataPath(...segments: string[]): string {
  return resolve(PROJECT_ROOT, "data", ...segments);
}
