export interface ReconnectConfig {
  initialMs: number;
  maxMs: number;
  factor: number;
  maxAttempts: number;
}

export class ReconnectManager {
  private config: ReconnectConfig;
  private attempts = 0;
  private healthyTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectedAt: number | null = null;

  constructor(config: ReconnectConfig) {
    this.config = config;
  }

  getNextDelay(): number {
    const jitter = 0.75 + Math.random() * 0.5; // 0.75-1.25
    const delay = Math.min(
      this.config.initialMs * Math.pow(this.config.factor, this.attempts),
      this.config.maxMs,
    );
    this.attempts++;
    return Math.round(delay * jitter);
  }

  shouldRetry(): boolean {
    return this.attempts < this.config.maxAttempts;
  }

  reset(): void {
    this.attempts = 0;
    this.disconnectedAt = null;
  }

  onHealthy(): void {
    if (this.healthyTimer) clearTimeout(this.healthyTimer);
    this.healthyTimer = setTimeout(() => {
      this.reset();
    }, 60_000);
  }

  onDisconnect(): void {
    if (this.healthyTimer) {
      clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }
    if (!this.disconnectedAt) {
      this.disconnectedAt = Date.now();
    }
  }

  getOfflineDuration(): number | null {
    if (!this.disconnectedAt) return null;
    return Date.now() - this.disconnectedAt;
  }

  cleanup(): void {
    if (this.healthyTimer) {
      clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }
  }
}
