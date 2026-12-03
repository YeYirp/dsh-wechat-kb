import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { MIB } from './units.js';

const DEFAULT_BASE = 'http://127.0.0.1:11434/v1';
const MAX_RESPONSE_BYTES = 4 * MIB;
const MAX_INPUT_CHARS = 3000;
const MAX_VECTOR_LENGTH = 4096;
const MAX_REQUESTS = 4;
let activeRequests = 0;

function offlineHost(hostname) {
    return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

export function normalizeVector(values) {
    if (!Array.isArray(values) || values.length < 2 || values.length > MAX_VECTOR_LENGTH || values.some((value) => !Number.isFinite(value))) return null;
    const norm = Math.hypot(...values);
    return norm > 0 && Number.isFinite(norm) ? values.map((value) => value / norm) : null;
}

export function cosine(left, right) {
    if (!left || !right || left.length !== right.length) return -1;
    let score = 0;
    for (let index = 0; index < left.length; index++) score += left[index] * right[index];
    return Math.max(-1, Math.min(1, score));
}

/** No proxy, redirect, DNS for localhost, or implicit external model. */
export function createEmbeddingClient(options) {
    const model = typeof options?.embeddingModel === 'string' && options.embeddingModel.trim();
    if (options?.enabled !== true || !model || model.length > 256) return null;
    let url;
    try { url = new URL(options.embeddingBaseUrl?.trim() || DEFAULT_BASE); }
    catch { return null; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    const local = offlineHost(url.hostname);
    if (!local && (options.embeddingAllowRemote !== true || url.protocol !== 'https:')) return null;
    const path = url.pathname.replace(/\/+$/, '');
    const mode = path.endsWith('/api/embeddings') ? 'ollama-legacy' : path.endsWith('/api/embed') ? 'ollama' : 'openai';
    url.pathname = mode === 'openai' && !path.endsWith('/embeddings') ? `${path || '/v1'}/embeddings` : path;
    const key = typeof options.embeddingApiKey === 'string' ? options.embeddingApiKey.trim() : '';
    if (/[\r\n]/.test(key)) return null;
    const timeoutMs = Math.max(100, Math.min(5000, Math.trunc(Number(options.embeddingTimeoutMs)) || 2000));
    // Include only the endpoint and model, not credentials, in the persistent identity.
    const identity = createHash('sha256').update(JSON.stringify([url.href, model])).digest('hex');
    return {
        identity,
        batchSize: mode === 'ollama-legacy' ? 1 : 12,
        async embed(input, signal) {
            if (typeof options.isActive === 'function' && options.isActive() !== true) throw new Error('embedding_inactive');
            if (!Array.isArray(input) || !input.length || input.length > this.batchSize) throw new Error('embedding_input');
            const strings = input.map((value) => String(value).slice(0, MAX_INPUT_CHARS));
            const body = JSON.stringify(mode === 'ollama-legacy' ? { model, prompt: strings[0] } : { model, input: strings });
            const payload = await directJsonPost(url, body, key, timeoutMs, signal);
            let vectors;
            if (mode === 'ollama-legacy') vectors = [payload?.embedding];
            else if (mode === 'ollama') vectors = payload?.embeddings;
            else if (Array.isArray(payload?.data) && payload.data.length === strings.length) {
                if (payload.data.every((item) => Number.isSafeInteger(item?.index))) {
                    const ordered = [...payload.data].sort((a, b) => a.index - b.index);
                    if (ordered.every((item, index) => item.index === index)) vectors = ordered.map((item) => item.embedding);
                } else if (payload.data.every((item) => item && item.index === undefined)) vectors = payload.data.map((item) => item.embedding);
            }
            if (!Array.isArray(vectors) || vectors.length !== strings.length) throw new Error('embedding_invalid_response');
            const normalized = vectors.map(normalizeVector);
            if (normalized.some((value) => !value || value.length !== normalized[0]?.length)) throw new Error('embedding_invalid_vector');
            return normalized;
        },
    };
}

function directJsonPost(url, body, key, timeoutMs, signal) {
    if (signal?.aborted || activeRequests >= MAX_REQUESTS) return Promise.reject(new Error('embedding_unavailable'));
    activeRequests++;
    return new Promise((resolve, reject) => {
        const submit = url.protocol === 'https:' ? httpsRequest : httpRequest;
        let request;
        let timer;
        let settled = false;
        const onAbort = () => request?.destroy(new Error('embedding_timeout'));
        const finish = (error, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            activeRequests--;
            if (error) reject(error); else resolve(value);
        };
        try {
            // Connect literally to loopback even if local resolver is misconfigured; TLS still verifies the original host.
            request = submit(url, {
                ...(url.hostname === 'localhost' ? { hostname: '127.0.0.1', ...(url.protocol === 'https:' ? { servername: 'localhost' } : {}) } : {}),
                method: 'POST', agent: false,
                headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...(key ? { authorization: `Bearer ${key}` } : {}) },
            }, (response) => {
                response.on('error', () => finish(new Error('embedding_response')));
                response.on('aborted', () => finish(new Error('embedding_response')));
                if (response.statusCode !== 200 || Number(response.headers['content-length']) > MAX_RESPONSE_BYTES) {
                    finish(new Error('embedding_http_error'));
                    request.destroy();
                    return;
                }
                const chunks = [];
                let size = 0;
                response.on('data', (chunk) => {
                    size += chunk.length;
                    if (size > MAX_RESPONSE_BYTES) { finish(new Error('embedding_response_size')); request.destroy(); }
                    else chunks.push(chunk);
                });
                response.on('end', () => {
                    try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
                    catch { finish(new Error('embedding_invalid_json')); }
                });
            });
            request.on('error', () => finish(new Error('embedding_unavailable')));
            timer = setTimeout(onAbort, timeoutMs);
            signal?.addEventListener('abort', onAbort, { once: true });
            if (signal?.aborted) onAbort();
            request.end(body);
        } catch { request?.destroy(); finish(new Error('embedding_unavailable')); }
    });
}
