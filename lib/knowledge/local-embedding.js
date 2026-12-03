import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { MINUTE_MS, SECOND_MS } from './units.js';

// MIT multilingual E5 from intfloat, converted by Xenova. These are static upstream files,
// not a model service: no user text, settings, or credentials are used for any request.
const REPO = 'Xenova/multilingual-e5-small';
const REVISION = '761b726dd34fb83930e26aab4e9ac3899aa1fa78';
const MODEL_ID = `${REPO}@${REVISION}:quantized:mean-l2:512:v1`;
const CACHE_FOLDER = `multilingual-e5-small-${REVISION}`;
const SOURCES = ['https://huggingface.co', 'https://hf-mirror.com'];
const FILES = [
    { name: 'tokenizer_config.json', size: 443, sha: 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b' },
    { name: 'tokenizer.json', size: 17082730, sha: '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39' },
    { name: 'model_quantized.onnx', source: 'onnx/model_quantized.onnx', size: 118308185, sha: 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193' },
];
const DIMENSIONS = 384;
const MAX_TOKENS = 512;
const MAX_TEXT = 3000;
const MAX_ROWS = 64;
const MAX_PENDING = 4;
const BATCH = 4;
const SETUP_TIMEOUT = 5 * MINUTE_MS;
const SOURCE_TIMEOUT = 2 * MINUTE_MS;
const CONNECT_TIMEOUT = 12 * SECOND_MS;
const RETRY_DELAY = 5 * MINUTE_MS;
const INFERENCE_TIMEOUT = 15 * SECOND_MS;

async function validFile(file, artifact, signal) {
    signal.throwIfAborted();
    const info = await stat(file).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    if (!info?.isFile() || info.size !== artifact.size) return false;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
    return hash.digest('hex') === artifact.sha;
}

async function download(source, artifact, partial, signal, fetchModel) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SOURCE_TIMEOUT);
    const connect = setTimeout(() => controller.abort(), CONNECT_TIMEOUT);
    const combined = AbortSignal.any([signal, controller.signal]);
    let response;
    try {
        response = await fetchModel(`${source}/${REPO}/resolve/${REVISION}/${artifact.source ?? artifact.name}`, {
            signal: combined, credentials: 'omit', method: 'GET', redirect: 'follow',
        });
        clearTimeout(connect);
        if (response.status !== 200 || !response.body || (response.url && new URL(response.url).protocol !== 'https:')) throw new Error('artifact_http');
        const hash = createHash('sha256');
        let size = 0;
        await pipeline(response.body, async function* (chunks) {
            for await (const chunk of chunks) {
                size += chunk.byteLength;
                if (size > artifact.size) throw new Error('artifact_size');
                hash.update(chunk);
                yield chunk;
            }
        }, createWriteStream(partial, { flags: 'wx', mode: 0o600 }), { signal: combined });
        if (size !== artifact.size || hash.digest('hex') !== artifact.sha) throw new Error('artifact_integrity');
    } finally {
        clearTimeout(timeout);
        clearTimeout(connect);
        // Also cancel unconsumed bodies (e.g., HTTP errors) without awaiting remote cleanup.
        controller.abort();
    }
}

async function prepareArtifacts(dir, signal, fetchModel) {
    await mkdir(dir, { recursive: true });
    // Prefer sources that worked earlier during this preparation (no repeated connection timeout).
    let first = 0;
    for (const artifact of FILES) {
        const file = join(dir, artifact.name);
        if (await validFile(file, artifact, signal)) continue;
        for (let attempt = 0; attempt < SOURCES.length; attempt++) {
            const sourceIndex = (first + attempt) % SOURCES.length;
            const partial = `${file}.${randomUUID()}.part`;
            try {
                await download(SOURCES[sourceIndex], artifact, partial, signal, fetchModel);
                signal.throwIfAborted();
                try { await rename(partial, file); }
                catch (error) { if (!await validFile(file, artifact, signal)) throw error; }
                first = sourceIndex;
                break;
            } catch {
                signal.throwIfAborted();
                if (attempt === SOURCES.length - 1) throw new Error('model_download');
            } finally {
                await rm(partial, { force: true }).catch(() => {});
            }
        }
    }
}

function validVectors(vectors, count) {
    return Array.isArray(vectors) && vectors.length === count && vectors.every((row) =>
        Array.isArray(row) && row.length === DIMENSIONS && row.every(Number.isFinite) && row.some((value) => value !== 0));
}

/** Starts asynchronously. Calls return null while warming, overloaded or unavailable. Texts must carry the model's query:/passage: prefix. */
export function createLocalEmbedding({ cacheDir, fetchModel = globalThis.fetch, retryDelay = RETRY_DELAY } = {}) {
    if (typeof cacheDir !== 'string' || !cacheDir.trim()) throw new TypeError('Local embeddings require a cache directory');
    const dir = resolve(cacheDir, CACHE_FOLDER);
    let state = 'idle';
    let failure;
    let retryAt = 0;
    let controller;
    let worker;
    let sequence = 0;
    const pending = new Map();

    function stopWorker() {
        const previous = worker;
        worker = undefined;
        previous?.terminate().catch(() => {});
        for (const request of pending.values()) request.finish(null);
    }

    function fail(reason) {
        if (state === 'disposed' || state === 'unavailable') return;
        failure = reason;
        state = 'unavailable';
        retryAt = Date.now() + retryDelay;
        stopWorker();
    }

    function initWorker(signal) {
        return new Promise((resolveReady, reject) => {
            const current = new Worker(new URL(import.meta.url), { workerData: { localKnowledgeEmbedding: true, dir }, execArgv: [] });
            worker = current;
            const onAbort = () => reject(new Error('setup_timeout'));
            signal.addEventListener('abort', onAbort, { once: true });
            current.on('message', (message) => {
                if (worker !== current) return;
                if (message.type === 'ready') {
                    signal.removeEventListener('abort', onAbort);
                    current.unref?.();
                    resolveReady();
                } else if (message.type === 'unavailable') {
                    signal.removeEventListener('abort', onAbort);
                    reject(new Error('runtime_unavailable'));
                } else if (message.type === 'vector') {
                    const entry = pending.get(message.id);
                    if (entry) entry.finish(validVectors(message.rows, entry.count) ? message.rows : null);
                }
            });
            const onExit = () => {
                signal.removeEventListener('abort', onAbort);
                if (worker !== current) return;
                reject(new Error('runtime_unavailable'));
                fail('runtime_unavailable');
            };
            current.on('exit', onExit);
            current.on('error', onExit);
            if (signal.aborted) onAbort();
        });
    }

    function start() {
        if (state === 'disposed' || state === 'preparing' || state === 'ready' || Date.now() < retryAt) return;
        state = 'preparing';
        failure = undefined;
        controller = new AbortController();
        const { signal } = controller;
        const timeout = setTimeout(() => controller.abort(), SETUP_TIMEOUT);
        timeout.unref?.();
        void (async () => {
            try {
                await prepareArtifacts(dir, signal, fetchModel);
                signal.throwIfAborted();
                await initWorker(signal);
                if (state === 'preparing') state = 'ready';
            } catch (error) {
                fail(signal.aborted ? 'setup_timeout' : error.message === 'model_download' ? 'model_download' : 'runtime_unavailable');
            } finally {
                clearTimeout(timeout);
            }
        })();
    }

    function embed(texts, { signal } = {}) {
        if (!Array.isArray(texts) || texts.length > MAX_ROWS || texts.some((text) => typeof text !== 'string' || !text.trim()) || signal?.aborted) return Promise.resolve(null);
        if (!texts.length) return Promise.resolve([]);
        start();
        if (state !== 'ready' || !worker || pending.size >= MAX_PENDING) return Promise.resolve(null);
        const id = ++sequence;
        return new Promise((resolveEmbed) => {
            const onAbort = () => {
                // Stop waiting immediately, but keep the slot occupied until the worker drains it.
                // Otherwise successive caller timeouts could build an unbounded queue in the worker.
                resolveEmbed(null);
            };
            const timeout = setTimeout(() => fail('inference_timeout'), INFERENCE_TIMEOUT);
            timeout.unref?.();
            const finish = (vectors) => {
                if (!pending.delete(id)) return;
                clearTimeout(timeout);
                signal?.removeEventListener('abort', onAbort);
                if (!pending.size) worker?.unref?.();
                resolveEmbed(vectors);
            };
            pending.set(id, { count: texts.length, finish });
            signal?.addEventListener('abort', onAbort, { once: true });
            worker.ref?.();
            try { worker.postMessage({ id, texts: texts.map((text) => text.slice(0, MAX_TEXT).toWellFormed()) }); }
            catch { fail('runtime_unavailable'); }
        });
    }

    return {
        modelId: MODEL_ID, start, embed,
        getStatus: () => ({ state, ...(failure ? { failure, retryAt } : {}) }),
        dispose() {
            state = 'disposed';
            failure = undefined;
            controller?.abort();
            stopWorker();
        },
    };
}

async function createInference(dir) {
    // 1.17.0 is the last official native package that ships CPU binaries without an install hook.
    // These binaries come from npm; the runtime itself never downloads code or weights.
    const [{ Tokenizer }, ort] = await Promise.all([import('@huggingface/tokenizers'), import('onnxruntime-node')]);
    const [tokenizerData, tokenizerConfig] = await Promise.all(['tokenizer.json', 'tokenizer_config.json'].map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8'))));
    const tokenizer = new Tokenizer(tokenizerData, tokenizerConfig);
    const model = await ort.InferenceSession.create(await readFile(join(dir, 'model_quantized.onnx')), {
        executionProviders: ['cpu'], graphOptimizationLevel: 'all', intraOpNumThreads: 1, interOpNumThreads: 1,
    });
    const paddingId = tokenizer.token_to_id(tokenizerConfig.pad_token);
    const endId = tokenizer.token_to_id(tokenizerConfig.eos_token);
    if (!Number.isInteger(paddingId) || !Number.isInteger(endId)) throw new Error('model_tokenizer');
    return async function infer(texts) {
        const rows = [];
        for (let startAt = 0; startAt < texts.length; startAt += BATCH) {
            const ids = texts.slice(startAt, startAt + BATCH).map((text) => {
                const encoded = tokenizer.encode(text, { add_special_tokens: true }).ids;
                if (encoded.length <= MAX_TOKENS) return encoded;
                return [...encoded.slice(0, MAX_TOKENS - 1), endId];
            });
            const width = Math.max(...ids.map((tokens) => tokens.length));
            const dims = [ids.length, width];
            const input = new BigInt64Array(ids.length * width).fill(BigInt(paddingId));
            const mask = new BigInt64Array(input.length);
            for (let row = 0; row < ids.length; row++) for (let token = 0; token < ids[row].length; token++) {
                input[row * width + token] = BigInt(ids[row][token]);
                mask[row * width + token] = 1n;
            }
            const { Tensor } = ort;
            const feeds = { input_ids: new Tensor('int64', input, dims), attention_mask: new Tensor('int64', mask, dims) };
            if (model.inputNames.includes('token_type_ids')) feeds.token_type_ids = new Tensor('int64', new BigInt64Array(input.length), dims);
            const { last_hidden_state: output } = await model.run(feeds);
            if (output?.type !== 'float32' || output.dims.length !== 3 || output.dims[0] !== ids.length || output.dims[1] !== width || output.dims[2] !== DIMENSIONS) throw new Error('model_output');
            try {
                for (let row = 0; row < ids.length; row++) {
                    const sums = new Array(DIMENSIONS).fill(0);
                    for (let token = 0; token < ids[row].length; token++) for (let col = 0; col < DIMENSIONS; col++) {
                        sums[col] += output.data[(row * width + token) * DIMENSIONS + col];
                    }
                    // Masked mean followed by L2 normalization: dividing by token count cancels out.
                    const norm = Math.hypot(...sums);
                    if (!Number.isFinite(norm) || norm <= 0) throw new Error('model_output');
                    rows.push(sums.map((value) => value / norm));
                }
            } finally { output.dispose?.(); }
        }
        return rows;
    };
}

if (!isMainThread && workerData?.localKnowledgeEmbedding === true) {
    try {
        const infer = await createInference(workerData.dir);
        // A small local probe verifies the real runtime, model and tokenizer before marking it ready.
        if (!validVectors(await infer(['query: embedding health check']), 1)) throw new Error('model_output');
        let queued = Promise.resolve();
        parentPort.on('message', ({ id, texts }) => {
            queued = queued.then(async () => {
                try { parentPort.postMessage({ type: 'vector', id, rows: await infer(texts) }); }
                catch { parentPort.postMessage({ type: 'vector', id, rows: null }); }
            });
        });
        parentPort.postMessage({ type: 'ready' });
    } catch { parentPort.postMessage({ type: 'unavailable' }); }
}
