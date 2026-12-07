/** 运维维护：媒体 TTL 清理、日志轮转、跨进程锁。 */
import { mkdir, open, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
export async function cleanupOldFiles(dir, maxAgeMs, now = Date.now()) {
    let removed = 0;
    let entries = [];
    try {
        entries = await readdir(dir);
    }
    catch {
        return 0;
    }
    for (const name of entries) {
        const path = join(dir, name);
        try {
            const info = await stat(path);
            if (info.isDirectory()) {
                removed += await cleanupOldFiles(path, maxAgeMs, now);
                continue;
            }
            if (now - info.mtimeMs > maxAgeMs) {
                await unlink(path);
                removed += 1;
            }
        }
        catch {
            // 单个失败不影响其它
        }
    }
    return removed;
}
export async function rotateLogFile(file, maxBytes, keep = 3) {
    try {
        const info = await stat(file);
        if (info.size <= maxBytes)
            return false;
        const { readFile } = await import('node:fs/promises');
        const lines = (await readFile(file, 'utf8')).split('\n').filter(line => line.trim() !== '');
        const kept = lines.slice(-Math.max(1, keep * 500));
        await writeFile(file + '.tmp', kept.join('\n') + '\n', 'utf8');
        const { rename } = await import('node:fs/promises');
        await rename(file + '.tmp', file);
        return true;
    }
    catch {
        return false;
    }
}
/** 跨进程锁：创建 .lock，超时/僵尸锁（30 秒）自动清理。 */
export async function acquireFileLock(file, timeoutMs = 3000) {
    const lock = file + '.lock';
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const handle = await open(lock, 'wx');
            await handle.writeFile(String(process.pid));
            await handle.close();
            return {
                release: async () => {
                    try {
                        await unlink(lock);
                    }
                    catch { /* 已释放 */ }
                },
            };
        }
        catch {
            try {
                const info = await stat(lock);
                if (Date.now() - info.mtimeMs > 30_000) {
                    await unlink(lock).catch(() => undefined);
                    continue;
                }
            }
            catch {
                // 锁刚被释放
            }
            await new Promise(resolve => setTimeout(resolve, 25));
        }
    }
    return undefined;
}
/** 确保目录存在，给清理器用。 */
export async function ensureDir(dir) {
    await mkdir(dir, { recursive: true });
}
