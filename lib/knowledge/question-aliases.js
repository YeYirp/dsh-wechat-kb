import { lstat, open } from 'node:fs/promises';

export const ALIAS_SUFFIX = '.qa.json';
const MAX_ALIAS_BYTES = 16_384;

/** Optional local companion. Read a bounded snapshot and ignore invalid or inaccessible files. */
export async function readQuestionAliases(documentPath) {
    if (typeof documentPath !== 'string' || !documentPath) return [];
    const path = documentPath + ALIAS_SUFFIX;
    let file;
    try {
        const before = await lstat(path);
        if (!before.isFile() || before.size > MAX_ALIAS_BYTES) return [];
        file = await open(path, 'r');
        const info = await file.stat();
        if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev || info.size > MAX_ALIAS_BYTES) return [];
        const buffer = Buffer.alloc(MAX_ALIAS_BYTES + 1);
        let offset = 0;
        while (offset < buffer.length) {
            const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
        }
        if (offset > MAX_ALIAS_BYTES) return [];
        const payload = JSON.parse(buffer.toString('utf8', 0, offset).replace(/^\uFEFF/, ''));
        const raw = Array.isArray(payload) ? payload : payload?.questions;
        if (!Array.isArray(raw) || raw.length < 3 || raw.length > 5 || raw.some(value => typeof value !== 'string' || !value.trim() || value.trim().length > 300)) return [];
        const unique = new Map(raw.map(value => [value.trim().normalize('NFKC').toLowerCase(), value.trim()]));
        return unique.size >= 3 ? [...unique.values()] : [];
    } catch {
        return [];
    } finally {
        await file?.close().catch(() => {});
    }
}
