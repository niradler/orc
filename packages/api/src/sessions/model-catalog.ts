import type { ChatModels } from "@orcai/core/chat";

const freshFor = 120_000;
const keepFor = 30 * 60_000;
const retryAfter = 5_000;
const pending: ChatModels = { models: [], warning: null, refreshing: true };

export class ModelCatalogCache {
  private readonly cached = new Map<
    string,
    { catalog: ChatModels; expiresAt: number; refreshAt: number }
  >();
  private readonly running = new Map<string, Promise<ChatModels>>();
  private readonly waiting = new Map<string, () => void>();

  async read(key: string, load: () => Promise<ChatModels>): Promise<ChatModels> {
    const now = Date.now();
    const entry = this.cached.get(key);
    const cached = entry && entry.expiresAt > now ? entry : undefined;
    if (cached && now < cached.refreshAt) return cached.catalog;
    const running = this.running.get(key);
    const waiting = cached ? { ...cached.catalog, refreshing: true } : pending;
    if (running) return cached ? waiting : running;
    if (this.waiting.has(key)) return waiting;
    if (this.running.size >= 2) {
      if (this.waiting.size < 8)
        this.waiting.set(key, () => {
          void this.read(key, load);
        });
      return waiting;
    }

    const refresh = load()
      .then((catalog) => {
        const now = Date.now();
        this.cached.delete(key);
        if (catalog.models.length) {
          this.cached.set(key, { catalog, expiresAt: now + keepFor, refreshAt: now + freshFor });
        } else if (cached?.catalog.models.length && cached.expiresAt > now) {
          this.cached.set(key, {
            catalog: {
              ...cached.catalog,
              warning: "Models could not be refreshed. Showing the last successful list.",
            },
            expiresAt: cached.expiresAt,
            refreshAt: now + retryAfter,
          });
        } else {
          this.cached.set(key, {
            catalog,
            expiresAt: now + retryAfter,
            refreshAt: now + retryAfter,
          });
        }
        if (this.cached.size > 32) {
          const oldest = this.cached.keys().next().value;
          if (oldest !== undefined) this.cached.delete(oldest);
        }
        return this.cached.get(key)?.catalog ?? catalog;
      })
      .finally(() => {
        this.running.delete(key);
        const next = this.waiting.entries().next().value;
        if (next) {
          this.waiting.delete(next[0]);
          next[1]();
        }
      });
    this.running.set(key, refresh);
    return cached ? waiting : refresh;
  }
}
