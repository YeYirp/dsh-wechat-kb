import { setTimeout as delay } from 'node:timers/promises';
import { indexLocalDocumentVectors } from './hybrid-retrieval.js';
import { getLocalDocument, listLocalDocumentIds, onLocalDocumentSaved } from './local-store.js';

export function startLocalVectorIndex(path, backend, { warn = () => {}, retryMs = 1000 } = {}) {
    const controller = new AbortController();
    const { signal } = controller;
    const pause = (ms) => delay(ms, undefined, { signal, ref: false });
    const saved = new Set();
    let existing = [];
    let cursor = 0;
    let running;
    const kick = () => {
        if (running || signal.aborted) return;
        running = Promise.resolve().then(async () => {
            while (!signal.aborted) {
                const savedId = saved.values().next().value;
                const id = savedId ?? existing[cursor++];
                if (id === undefined) { existing = []; cursor = 0; return; }
                saved.delete(id);
                let failures = 0;
                while (!signal.aborted) {
                    const status = backend.getStatus?.();
                    if (status?.state === 'preparing' || status?.retryAt > Date.now()) {
                        await pause(status.retryAt ? Math.min(60000, Math.max(1, status.retryAt - Date.now())) : retryMs);
                        continue;
                    }
                    backend.start?.();
                    try {
                        const document = await getLocalDocument(path, id);
                        if (document && !signal.aborted) await indexLocalDocumentVectors(path, document, backend, signal);
                        break;
                    } catch {
                        if (signal.aborted) break;
                        const next = backend.getStatus?.();
                        if (!next || next.state === 'ready') {
                            if (++failures >= 3) { warn('本地资料向量生成失败；正文已保留，下次启用时会重试。'); break; }
                        }
                        await pause(retryMs);
                    }
                }
            }
        }).catch(() => {}).finally(() => {
            running = undefined;
            if (!signal.aborted && (saved.size || cursor < existing.length)) kick();
        });
    };
    const unsubscribe = onLocalDocumentSaved(path, (id) => { saved.add(id); kick(); });
    const scan = listLocalDocumentIds(path).then((ids) => {
        if (!signal.aborted) { existing = ids; kick(); }
    }).catch(() => { if (!signal.aborted) warn('未能扫描已有资料的向量索引。'); });
    return {
        async waitForIdle() { await scan; while (running) await running; },
        stop() { unsubscribe(); controller.abort(); saved.clear(); existing = []; },
    };
}
