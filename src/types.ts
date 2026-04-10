export interface WhitelistContact {
  id: string;
  name: string;
}

export interface WhitelistGroup {
  id: string;
  name: string;
  requireMention: boolean;
}

export interface WhitelistConfig {
  contacts: WhitelistContact[];
  groups: WhitelistGroup[];
}

export interface WhitelistEntry {
  id: string;
  name: string;
  type: "contact" | "group";
  requireMention?: boolean;
}

export interface Settings {
  sessionTimeoutMinutes: number;
  dayResetHour: number;
  historyBufferSize: number;
  textChunkLimit: number;
  mediaMaxMb: number;
  apiPort: number;
  reconnect: {
    initialMs: number;
    maxMs: number;
    factor: number;
    maxAttempts: number;
  };
}

export interface HistoryEntry {
  id: string;
  jid: string;
  sender: string;
  senderName: string;
  timestamp: number;
  type: "text" | "image" | "document" | "audio" | "video" | "sticker" | "unknown";
  text: string;
  mediaPath?: string;
  mediaDescriptor?: string;
}

export interface SessionInfo {
  name: string;
  jid: string;
  tmuxSession: string;
  lastActivity: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}
