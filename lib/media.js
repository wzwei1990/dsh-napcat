/** 媒体收发：本地文件 ↔ base64、URL 下载、收件目录。NapCat 在远端时一律用 base64。 */
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;
/** 视频单独给更大的上限：群里的短视频十几 MB 很常见，按 20MB 卡会直接丢。 */
export const DEFAULT_MAX_VIDEO_BYTES = 120 * 1024 * 1024;
/** go-cqhttp/qq-protocol 的 video 段硬上限是 100MB（>= 该值会被直接拒绝）。 */
export const GOCQ_MAX_VIDEO_BYTES = 100 * 1024 * 1024;
/** 本机所有非回环 IPv4（用于给同网段容器挑一个可访问的回调地址）。 */
export function lanIPv4List() {
    const result = [];
    for (const entries of Object.values(networkInterfaces())) {
        for (const entry of entries ?? []) {
            const family = entry.family;
            if ((family === 'IPv4' || family === 4) && !entry.internal)
                result.push(entry.address);
        }
    }
    return [...new Set(result)];
}
/** 选择给 go-cqhttp 拉取媒体用的主机：优先显式配置，否则取本机内网 IPv4。 */
export function pickMediaHost(override) {
    const raw = (override ?? '').trim();
    if (raw !== '') {
        if (/^https?:\/\//i.test(raw)) {
            try {
                return new URL(raw).hostname;
            }
            catch {
                return raw;
            }
        }
        return raw.replace(/\/+$/, '');
    }
    const candidates = lanIPv4List().filter(ip => !ip.startsWith('169.254.'));
    const privateOne = candidates.find(ip => ip.startsWith('10.') || ip.startsWith('172.') || ip.startsWith('192.168.'));
    return privateOne ?? candidates[0] ?? '127.0.0.1';
}
const VIDEO_MIME = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.mkv': 'video/x-matroska',
    '.flv': 'video/x-flv',
    '.avi': 'video/x-msvideo',
};
/**
 * 起一个临时 HTTP 服务，把单个本地视频暴露给同网段的 Go 协议端（go-cqhttp/qq-protocol）。
 * 只监听随机路径 `/media/<token>/<name>`，发送结束后调用 close()。
 */
export async function startTempFileServer(filePath, opts = {}) {
    const info = await stat(filePath);
    if (!info.isFile())
        throw new Error('不是文件: ' + filePath);
    const maxBytes = opts.maxBytes ?? GOCQ_MAX_VIDEO_BYTES;
    if (info.size === 0)
        throw new Error('文件是空的: ' + filePath);
    if (info.size > maxBytes) {
        throw new Error('视频超过上限 ' + Math.round(maxBytes / 1024 / 1024) + 'MB（实际 ' + Math.round(info.size / 1024) + 'KB）: ' + filePath);
    }
    const fileName = safeName(basename(filePath), 'video.mp4');
    const token = randomBytes(12).toString('hex');
    const pathname = '/media/' + token + '/' + encodeURIComponent(fileName);
    const mime = VIDEO_MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
    const server = createServer((req, res) => {
        try {
            const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
            if (reqUrl.pathname !== pathname) {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end('not found');
                return;
            }
            if (req.method !== 'GET' && req.method !== 'HEAD') {
                res.writeHead(405, { 'Content-Type': 'text/plain' });
                res.end('method not allowed');
                return;
            }
            const rangeHeader = req.headers.range;
            if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
                const [startRaw, endRaw] = rangeHeader.slice(6).split('-');
                let start = Number(startRaw);
                let end = endRaw === undefined || endRaw === '' ? info.size - 1 : Number(endRaw);
                if (!Number.isFinite(start) || start < 0)
                    start = 0;
                if (!Number.isFinite(end) || end >= info.size)
                    end = info.size - 1;
                if (start > end) {
                    res.writeHead(416, { 'Content-Range': 'bytes */' + String(info.size) });
                    res.end();
                    return;
                }
                res.writeHead(206, {
                    'Content-Type': mime,
                    'Content-Length': String(end - start + 1),
                    'Content-Range': 'bytes ' + String(start) + '-' + String(end) + '/' + String(info.size),
                    'Accept-Ranges': 'bytes',
                });
                if (req.method === 'HEAD') {
                    res.end();
                    return;
                }
                createReadStream(filePath, { start, end }).pipe(res);
                return;
            }
            res.writeHead(200, {
                'Content-Type': mime,
                'Content-Length': String(info.size),
                'Accept-Ranges': 'bytes',
            });
            if (req.method === 'HEAD') {
                res.end();
                return;
            }
            createReadStream(filePath).pipe(res);
        }
        catch {
            try {
                res.writeHead(500);
                res.end();
            }
            catch {
                // 连接已经断了，忽略
            }
        }
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '0.0.0.0', () => {
            server.off('error', reject);
            resolve();
        });
    });
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const host = pickMediaHost(opts.host).replace(/^\[|\]$/g, '');
    const hostForUrl = host.includes(':') ? '[' + host + ']' : host;
    const url = 'http://' + hostForUrl + ':' + String(port) + pathname;
    let closed = false;
    const close = async () => {
        if (closed)
            return;
        closed = true;
        await new Promise(resolve => {
            const timer = setTimeout(() => {
                try {
                    server.closeAllConnections?.();
                }
                catch {
                    // ignore
                }
                resolve();
            }, 1500);
            timer.unref();
            server.close(() => {
                clearTimeout(timer);
                resolve();
            });
            server.closeIdleConnections?.();
        });
    };
    return { url, fileName, bytes: info.size, close };
}
export function isHttpUrl(text) {
    return /^https?:\/\//i.test(text);
}
/** 把任意名字洗成安全的单段文件名。 */
export function safeName(name, fallback) {
    const base = basename(name.replace(/[\\/]+$/, ''))
        .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
        .trim();
    if (base === '' || base === '.' || base === '..')
        return fallback;
    return base.slice(0, 80);
}
/** 每个会话自己的收件箱目录（在会话 cwd 下，agent 可直接读取）。 */
export async function ensureInbox(cwd) {
    const dir = join(cwd, 'napcat-inbox');
    await mkdir(dir, { recursive: true });
    return dir;
}
/** 插件自己的临时目录（下载 URL 用）。 */
export async function ensureTempDir() {
    const dir = join(tmpdir(), 'dsh-napcat');
    await mkdir(dir, { recursive: true });
    return dir;
}
/** 下载到目录，返回本地绝对路径；超限直接抛错。 */
export async function downloadToFile(url, dir, name, maxBytes) {
    const response = await fetch(url);
    if (!response.ok)
        throw new Error('下载失败 HTTP ' + response.status + ': ' + url);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
        throw new Error('文件超过上限 ' + Math.round(maxBytes / 1024 / 1024) + 'MB（实际 ' + Math.round(buffer.byteLength / 1024) + 'KB）');
    }
    const target = join(dir, Date.now().toString(36) + '-' + safeName(name, 'download'));
    await writeFile(target, buffer);
    return { path: target, bytes: buffer.byteLength };
}
/** 本地文件 → base64://（NapCat 在远端也能用）。 */
export async function localToBase64Url(path, maxBytes) {
    const buffer = await readFile(path);
    if (buffer.byteLength > maxBytes) {
        throw new Error('文件超过上限 ' + Math.round(maxBytes / 1024 / 1024) + 'MB（实际 ' + Math.round(buffer.byteLength / 1024) + 'KB）: ' + path);
    }
    return { url: 'base64://' + buffer.toString('base64'), bytes: buffer.byteLength, name: safeName(path, 'file') };
}
/** 路径或 URL → base64://（URL 先下到临时目录）。 */
export async function sourceToBase64Url(source, maxBytes) {
    if (!isHttpUrl(source))
        return await localToBase64Url(source, maxBytes);
    const dir = await ensureTempDir();
    const name = safeName(source.split('?')[0]?.split('/').pop() ?? 'download', 'download');
    const { path, bytes } = await downloadToFile(source, dir, name, maxBytes);
    return { url: 'base64://' + (await readFile(path)).toString('base64'), bytes, name };
}
/** base64://… → Buffer（收文件时 NapCat 可能直接回 base64）。 */
export function base64UrlToBuffer(value) {
    const raw = value.startsWith('base64://') ? value.slice('base64://'.length) : value;
    return Buffer.from(raw, 'base64');
}
/** 从「file:///path」「C:\\x\\y.png」「a.png」里取一个像样的文件名。 */
export function nameFromRef(ref, fallback) {
    let candidate = ref;
    if (candidate.startsWith('file://'))
        candidate = candidate.slice('file://'.length);
    candidate = candidate.split('?')[0] ?? candidate;
    const segments = candidate.split(/[\\/]/);
    return safeName(segments[segments.length - 1] ?? '', fallback);
}
/** 按魔数判断图片类型（附件服务会校验声明类型，必须准确）。 */
export function imageMediaType(buffer) {
    if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)
        return 'image/png';
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)
        return 'image/jpeg';
    if (buffer.length >= 6 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46)
        return 'image/gif';
    if (buffer.length >= 12 &&
        buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
        buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50)
        return 'image/webp';
    return undefined;
}
/**
 * 清理收件箱里的旧媒体（napcat-inbox 根目录下的图片/视频/音频）。
 * - 只删文件，不碰子目录（imgs/ 由 ImageCache 按日期目录自己清）
 * - 保留 _image-debug.log
 * 返回删掉的文件数。
 */
export async function pruneInbox(inbox, retentionDays, now = Date.now()) {
    if (retentionDays <= 0)
        return 0;
    const cutoff = now - retentionDays * 86_400_000;
    let removed = 0;
    let entries;
    try {
        entries = await readdir(inbox, { withFileTypes: true });
    }
    catch {
        return 0;
    }
    for (const entry of entries) {
        if (!entry.isFile())
            continue;
        // 插件自己的元数据（日志、图片频次表）不当作要清理的媒体
        if (entry.name.startsWith('_'))
            continue;
        const path = join(inbox, entry.name);
        try {
            const info = await stat(path);
            if (info.mtimeMs < cutoff) {
                await rm(path, { force: true });
                removed += 1;
            }
        }
        catch {
            // 单个文件失败不影响其它
        }
    }
    return removed;
}
/**
 * 流式下载到文件（视频用）：边下边写，内存占用与文件大小无关；
 * 超过 maxBytes 立刻中断并删掉半成品。
 */
export async function downloadToFileStream(url, dir, name, maxBytes) {
    const response = await fetch(url);
    if (!response.ok)
        throw new Error('下载失败 HTTP ' + response.status + ': ' + url);
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > maxBytes) {
        throw new Error('文件超过上限 ' + Math.round(maxBytes / 1024 / 1024) + 'MB（实际 ' + Math.round(declared / 1024 / 1024) + 'MB）');
    }
    const target = join(dir, Date.now().toString(36) + '-' + safeName(name, 'download'));
    const handle = await open(target, 'w');
    let bytes = 0;
    try {
        if (response.body === null)
            throw new Error('服务器没有返回内容');
        for await (const chunk of response.body) {
            bytes += chunk.byteLength;
            if (bytes > maxBytes)
                throw new Error('文件超过上限 ' + Math.round(maxBytes / 1024 / 1024) + 'MB');
            await handle.write(chunk);
        }
    }
    catch (error) {
        await handle.close();
        await rm(target, { force: true });
        throw error;
    }
    await handle.close();
    return { path: target, bytes };
}
/** 远端图片 → base64://（可带 Referer 等头；B 站图床对 Referer 敏感） */
export function normalizeRemoteUrl(raw) {
    const url = raw.trim();
    if (url === '')
        return url;
    if (url.startsWith('//'))
        return 'https:' + url;
    if (url.startsWith('http://'))
        return 'https://' + url.slice('http://'.length);
    return url;
}
export async function fetchToBase64Url(url, maxBytes, headers = {}) {
    const response = await fetch(normalizeRemoteUrl(url), {
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(15000),
    });
    if (!response.ok)
        throw new Error('HTTP ' + String(response.status) + ': ' + url);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
        throw new Error('图片超过上限 ' + Math.round(maxBytes / 1024 / 1024) + 'MB（实际 ' + Math.round(buffer.byteLength / 1024) + 'KB）: ' + url);
    }
    const name = safeName(url.split('?')[0]?.split('/').pop() ?? 'cover.jpg', 'cover.jpg');
    return { url: 'base64://' + buffer.toString('base64'), bytes: buffer.byteLength, name };
}
