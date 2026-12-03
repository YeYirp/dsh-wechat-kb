import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { normalizeVector } from './embedding-client.js';

const VERSION = 1;
const MAX_SIDECAR_BYTES = 12 * 1024 * 1024;

export function hash(value) {
    return createHash('sha256').update(value).digest('hex');
}

export function documentFingerprint({ title, content, blocks, questionAliases }) {
    return hash(JSON.stringify([title, content, blocks ?? null, questionAliases ?? null]));
}

/** Bounded I/O workers with stable result ordering. */
export async function mapConcurrent(items, count, visit) {
    let cursor = 0;
    const results = [];
    await Promise.all(Array.from({ length: Math.min(items.length, count) }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await visit(items[index], index);
        }
    }));
    return results;
}

async function readEntry(path) {
    try {
        if ((await stat(path)).size > MAX_SIDECAR_BYTES) return null;
        const value = JSON.parse(await readFile(path, 'utf8'));
        return value?.version === VERSION ? value : null;
    } catch { return null; }
}

async function writeEntry(path, data) {
    const text = JSON.stringify({ ...data, version: VERSION });
    if (Buffer.byteLength(text) > MAX_SIDECAR_BYTES) return false;
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await rename(temporary, path);
        return true;
    } catch {
        await unlink(temporary).catch(() => undefined);
        return false;
    }
}

export function createHybridSidecar(path, embeddingIdentity) {
    const directory = `${path}.hybrid`;
    const lexicalPath = (id) => join(directory, 'blocks', `${hash(id)}.json`);
    const vectorPath = (key) => join(directory, 'vectors', embeddingIdentity, key.slice(0, 2), `${key}.json`);
    return {
        async readBlocks(id, documentDigest) {
            const value = await readEntry(lexicalPath(id));
            return value?.documentDigest === documentDigest && Array.isArray(value?.blocks) ? value : null;
        },
        async writeBlocks(id, documentDigest, document) {
            await writeEntry(lexicalPath(id), { ...document, documentDigest });
        },
        // Content-addressed, provider-specific vectors: no query text, model credentials, or endpoint in the file.
        // Concurrent processes writing the same key cannot replace an unrelated input's vector.
        async readVector(key) {
            const data = await readEntry(vectorPath(key));
            return data?.key === key ? normalizeVector(data.vector) : null;
        },
        async writeVector(key, vector) {
            return writeEntry(vectorPath(key), { key, vector });
        },
    };
}
