import { readFileSync, watch } from "node:fs";
import { getConfigPath } from "./config.js";
import type { WhitelistConfig, WhitelistEntry } from "./types.js";

let whitelist: WhitelistConfig = { contacts: [], groups: [] };
let watcherInitialized = false;

function load(): void {
  const raw = readFileSync(getConfigPath("whitelist.json"), "utf-8");
  whitelist = JSON.parse(raw) as WhitelistConfig;
}

export function loadWhitelist(): void {
  load();

  if (!watcherInitialized) {
    watcherInitialized = true;
    const path = getConfigPath("whitelist.json");
    let debounce: ReturnType<typeof setTimeout> | null = null;

    watch(path, () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        try {
          load();
          console.log("[filter] Whitelist reloaded");
        } catch (err) {
          console.error("[filter] Failed to reload whitelist:", err);
        }
      }, 500);
    });
  }
}

export function getWhitelist(): WhitelistConfig {
  return whitelist;
}

export function isWhitelisted(jid: string): WhitelistEntry | null {
  const contact = whitelist.contacts.find((c) => c.id === jid);
  if (contact) {
    return { id: contact.id, name: contact.name, type: "contact" };
  }

  const group = whitelist.groups.find((g) => g.id === jid);
  if (group) {
    return {
      id: group.id,
      name: group.name,
      type: "group",
      requireMention: group.requireMention,
    };
  }

  return null;
}

export function resolveRecipient(
  nameOrNumber: string,
): { jid: string; name: string } | null {
  const lower = nameOrNumber.toLowerCase();

  for (const c of whitelist.contacts) {
    if (c.name.toLowerCase() === lower || c.id === nameOrNumber) {
      return { jid: c.id, name: c.name };
    }
  }

  for (const g of whitelist.groups) {
    if (g.name.toLowerCase() === lower || g.id === nameOrNumber) {
      return { jid: g.id, name: g.name };
    }
  }

  // Try as raw phone number — append @s.whatsapp.net if needed
  const cleaned = nameOrNumber.replace(/[^0-9]/g, "");
  if (cleaned.length >= 7) {
    const jid = `${cleaned}@s.whatsapp.net`;
    const match = whitelist.contacts.find((c) => c.id === jid);
    if (match) {
      return { jid: match.id, name: match.name };
    }
  }

  return null;
}

export function shouldProcessGroupMessage(
  jid: string,
  mentionedJids: string[],
  botJid: string,
): boolean {
  const group = whitelist.groups.find((g) => g.id === jid);
  if (!group) return false;
  if (!group.requireMention) return true;

  // Check if bot was @-mentioned
  const botNumber = botJid.replace(/@.*/, "");
  return mentionedJids.some((m) => m.replace(/@.*/, "") === botNumber);
}
