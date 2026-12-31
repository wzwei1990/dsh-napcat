/** 媒体收发：本地文件 ↔ base64、URL 下载、收件目录。NapCat 在远端时一律用 base64。 */
export declare const DEFAULT_MAX_IMAGE_BYTES: number;
export declare const DEFAULT_MAX_FILE_BYTES: number;
/** 视频单独给更大的上限：群里的短视频十几 MB 很常见，按 20MB 卡会直接丢。 */
export declare const DEFAULT_MAX_VIDEO_BYTES: number;
/** go-cqhttp/qq-protocol 的 video 段硬上限是 100MB（>= 该值会被直接拒绝）。 */
export declare const GOCQ_MAX_VIDEO_BYTES: number;
/** 本机所有非回环 IPv4（用于给同网段容器挑一个可访问的回调地址）。 */
export declare function lanIPv4List(): string[];
/** 选择给 go-cqhttp 拉取媒体用的主机：优先显式配置，否则取本机内网 IPv4。 */
export declare function pickMediaHost(override?: string): string;
export interface TempFileServer {
    /** 给 go-cqhttp 的 video 段用的 URL（带随机路径，只有本次发送期间存在）。 */
    url: string;
    fileName: string;
    bytes: number;
    close(): Promise<void>;
}
/**
 * 起一个临时 HTTP 服务，把单个本地视频暴露给同网段的 Go 协议端（go-cqhttp/qq-protocol）。
 * 只监听随机路径 `/media/<token>/<name>`，发送结束后调用 close()。
 */
export declare function startTempFileServer(filePath: string, opts?: {
    host?: string;
    maxBytes?: number;
}): Promise<TempFileServer>;
export declare function isHttpUrl(text: string): boolean;
/** 把任意名字洗成安全的单段文件名。 */
export declare function safeName(name: string, fallback: string): string;
/** 每个会话自己的收件箱目录（在会话 cwd 下，agent 可直接读取）。 */
export declare function ensureInbox(cwd: string): Promise<string>;
/** 插件自己的临时目录（下载 URL 用）。 */
export declare function ensureTempDir(): Promise<string>;
/** 下载到目录，返回本地绝对路径；超限直接抛错。 */
export declare function downloadToFile(url: string, dir: string, name: string, maxBytes: number): Promise<{
    path: string;
    bytes: number;
}>;
/** 本地文件 → base64://（NapCat 在远端也能用）。 */
export declare function localToBase64Url(path: string, maxBytes: number): Promise<{
    url: string;
    bytes: number;
    name: string;
}>;
/** 路径或 URL → base64://（URL 先下到临时目录）。 */
export declare function sourceToBase64Url(source: string, maxBytes: number): Promise<{
    url: string;
    bytes: number;
    name: string;
}>;
/** base64://… → Buffer（收文件时 NapCat 可能直接回 base64）。 */
export declare function base64UrlToBuffer(value: string): Buffer;
/** 从「file:///path」「C:\\x\\y.png」「a.png」里取一个像样的文件名。 */
export declare function nameFromRef(ref: string, fallback: string): string;
/** 按魔数判断图片类型（附件服务会校验声明类型，必须准确）。 */
export declare function imageMediaType(buffer: Buffer): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | undefined;
/**
 * 清理收件箱里的旧媒体（napcat-inbox 根目录下的图片/视频/音频）。
 * - 只删文件，不碰子目录（imgs/ 由 ImageCache 按日期目录自己清）
 * - 保留 _image-debug.log
 * 返回删掉的文件数。
 */
export declare function pruneInbox(inbox: string, retentionDays: number, now?: number): Promise<number>;
/**
 * 流式下载到文件（视频用）：边下边写，内存占用与文件大小无关；
 * 超过 maxBytes 立刻中断并删掉半成品。
 */
export declare function downloadToFileStream(url: string, dir: string, name: string, maxBytes: number): Promise<{
    path: string;
    bytes: number;
}>;
/** 远端图片 → base64://（可带 Referer 等头；B 站图床对 Referer 敏感） */
export declare function normalizeRemoteUrl(raw: string): string;
export declare function fetchToBase64Url(url: string, maxBytes: number, headers?: Record<string, string>): Promise<{
    url: string;
    bytes: number;
    name: string;
}>;
