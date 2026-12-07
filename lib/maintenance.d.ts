export declare function cleanupOldFiles(dir: string, maxAgeMs: number, now?: number): Promise<number>;
export declare function rotateLogFile(file: string, maxBytes: number, keep?: number): Promise<boolean>;
export interface LockHandle {
    release(): Promise<void>;
}
/** 跨进程锁：创建 .lock，超时/僵尸锁（30 秒）自动清理。 */
export declare function acquireFileLock(file: string, timeoutMs?: number): Promise<LockHandle | undefined>;
/** 确保目录存在，给清理器用。 */
export declare function ensureDir(dir: string): Promise<void>;
