export const PARSE_TTL_MS = 30 * 60_000;
export const PARSE_ERROR_TTL_MS = 2 * 60_000;
export function canonicalKey(kind, raw) {
    const text = raw.trim();
    if (kind === 'bili' || kind === 'douyin' || kind === 'url') {
        try {
            const url = new URL(text);
            url.hash = '';
            // 常见跟踪参数去掉，避免同一视频不同分享链接被当成两条
            for (const name of ['spm_id_from', 'vd_source', 'share_source', 'share_medium', 'share_plat', 'share_tag', 'timestamp', 'unique_k']) {
                url.searchParams.delete(name);
            }
            return url.toString();
        }
        catch {
            return text;
        }
    }
    return text;
}
export class ParseStore {
    now;
    entries = new Map();
    constructor(now = Date.now) {
        this.now = now;
    }
    prune() {
        const now = this.now();
        for (const [key, entry] of this.entries) {
            if (entry.inflight === undefined && entry.expiresAt <= now)
                this.entries.delete(key);
        }
    }
    get(kind, raw) {
        const key = canonicalKey(kind, raw);
        const entry = this.entries.get(key);
        if (entry === undefined)
            return undefined;
        if (entry.inflight === undefined && entry.expiresAt <= this.now()) {
            this.entries.delete(key);
            return undefined;
        }
        return entry;
    }
    /** 命中缓存直接返回；否则解析一次（并发调用共享同一个 inflight）。 */
    async resolve(kind, raw, loader) {
        this.prune();
        const key = canonicalKey(kind, raw);
        const existing = this.get(kind, key);
        if (existing !== undefined) {
            if (existing.inflight !== undefined)
                await existing.inflight;
            return existing;
        }
        const entry = { key, kind, parsedAt: this.now(), expiresAt: this.now() + PARSE_TTL_MS };
        this.entries.set(key, entry);
        entry.inflight = (async () => {
            try {
                const value = await loader();
                entry.result = value.result;
                entry.block = value.block;
                entry.storyboard = value.storyboard;
                entry.parsedAt = this.now();
                entry.expiresAt = entry.parsedAt + PARSE_TTL_MS;
                entry.error = undefined;
                return value.result;
            }
            catch (error) {
                entry.error = error instanceof Error ? error.message : String(error);
                entry.parsedAt = this.now();
                entry.expiresAt = entry.parsedAt + PARSE_ERROR_TTL_MS;
                return undefined;
            }
            finally {
                entry.inflight = undefined;
            }
        })();
        await entry.inflight;
        return entry;
    }
    markUsed(kind, raw) {
        const entry = this.get(kind, raw);
        if (entry !== undefined)
            entry.usedAt = this.now();
    }
    used(kind, raw) {
        return this.get(kind, raw)?.usedAt !== undefined;
    }
    size() {
        this.prune();
        return this.entries.size;
    }
    clear() {
        this.entries.clear();
    }
}
