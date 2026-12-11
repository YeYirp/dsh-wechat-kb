import assert from 'node:assert/strict';
import test from 'node:test';
import { createMineruScheduler } from './media-services.js';

function response(status, retryAfter) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(retryAfter == null ? {} : { 'retry-after': retryAfter }),
        body: { async cancel() {} },
    };
}

async function withFetch(stub, work) {
    const original = globalThis.fetch;
    globalThis.fetch = stub;
    try {
        await work();
    }
    finally {
        globalThis.fetch = original;
    }
}

function clock() {
    let time = 1_700_000_000_000;
    const delays = [];
    return {
        delays,
        now: () => time,
        random: () => 0.5,
        pause: async (ms) => { delays.push(ms); time += ms; },
    };
}

test('429 按 Retry-After（秒或日期）退避后恢复；给不出有效值就走指数退避', async () => {
    for (const header of ['2', new Date(1_700_000_002_000).toUTCString(), 'invalid']) {
        const timing = clock();
        const scheduler = createMineruScheduler(timing);
        let calls = 0;
        await withFetch(async () => (++calls <= 2 ? response(429, header) : response(200)), async () => {
            const result = await scheduler.request('https://mineru.test', {}, timing.now() + 10000, async () => 'ok');
            assert.equal(result, 'ok');
            assert.equal(calls, 3);
            if (header === '2') assert.deepEqual(timing.delays, [2000, 2000]);
            else if (header === 'invalid') assert.deepEqual(timing.delays, [625, 1250]);
            else assert.deepEqual(timing.delays, [2000, 1250]);
        });
    }
});

test('网络错误与 5xx 最多试四次，永久性 HTTP 错误只试一次', async () => {
    for (const failure of [500, 503, 'network', 400, 401, 403, 413, 415, 422]) {
        const timing = clock();
        const scheduler = createMineruScheduler(timing);
        let calls = 0;
        await withFetch(async () => {
            calls += 1;
            if (failure === 'network') throw new TypeError('fetch failed');
            return response(failure);
        }, async () => {
            await assert.rejects(scheduler.request('https://mineru.test', {}, timing.now() + 10000, async () => 'ok'));
            assert.equal(calls, failure === 'network' || failure >= 500 ? 4 : 1);
        });
    }
});

test('Retry-After 超出总预算时立刻放弃，不提前重试', async () => {
    const timing = clock();
    const scheduler = createMineruScheduler(timing);
    let calls = 0;
    await withFetch(async () => { calls += 1; return response(429, '60'); }, async () => {
        await assert.rejects(scheduler.request('https://mineru.test', {}, timing.now() + 5000, async () => 'ok'), /总时间预算/);
        assert.equal(calls, 1);
        assert.deepEqual(timing.delays, []);
    });
});

test('429 重试用尽后保留共享冷却，但不会把下一个文件也禁掉', async () => {
    const timing = clock();
    const scheduler = createMineruScheduler(timing);
    let calls = 0;
    await withFetch(async () => (++calls <= 4 ? response(429, '1') : response(200)), async () => {
        await assert.rejects(scheduler.request('https://mineru.test', {}, timing.now() + 20000, async () => 'ok'), /429/);
        assert.equal(calls, 4);
        assert.equal(await scheduler.request('https://mineru.test', {}, timing.now() + 20000, async () => 'next file'), 'next file');
        assert.equal(calls, 5);
        assert.deepEqual(timing.delays, [1000, 1250, 2500, 5000]);
    });
});

test('一个请求在等 429 冷却时，共用同一个调度器的其他请求一起等', async () => {
    const timing = clock();
    const scheduler = createMineruScheduler(timing);
    let calls = 0;
    await withFetch(async () => {
        calls += 1;
        return calls === 1 ? response(429, '60') : response(200);
    }, async () => {
        await assert.rejects(scheduler.request('https://mineru.test', {}, timing.now() + 5000, async () => 'ok'), /预算/);
        const next = scheduler.request('https://mineru.test', {}, timing.now() + 5000, async () => 'ok');
        await assert.rejects(next, /预算/);
        assert.equal(calls, 1);
        await timing.pause(60000);
        assert.equal(await scheduler.request('https://mineru.test', {}, timing.now() + 5000, async () => 'recovered'), 'recovered');
    });
});

test('有界 FIFO 队列：满了就拒绝，前面的失败会释放槽位', async () => {
    const scheduler = createMineruScheduler({ concurrency: 1, maxQueue: 2 });
    const order = [];
    let release;
    const deadline = Date.now() + 5000;
    const first = scheduler.run(() => new Promise((resolve) => { release = resolve; }), deadline);
    await Promise.resolve();
    const second = scheduler.run(async () => { order.push(2); throw new Error('file failed'); }, deadline);
    const rejected = assert.rejects(second, /file failed/);
    const third = scheduler.run(async () => { order.push(3); return 'recovered'; }, deadline);
    await assert.rejects(scheduler.run(async () => 'overflow', deadline), /队列已满/);
    release('first');
    assert.equal(await first, 'first');
    await rejected;
    assert.equal(await third, 'recovered');
    assert.deepEqual(order, [2, 3]);
});

test('排队中的任务和卡住的响应都在同一预算内过期', async () => {
    const scheduler = createMineruScheduler({ concurrency: 1 });
    const deadline = Date.now() + 35;
    const first = scheduler.run(() => new Promise(() => {}), deadline);
    let called = false;
    const queued = scheduler.run(() => { called = true; }, deadline - 5);
    await Promise.all([assert.rejects(first, /预算/), assert.rejects(queued, /超时/)]);
    assert.equal(called, false);
    await withFetch(async () => response(200), async () => {
        await assert.rejects(scheduler.request('https://mineru.test', {}, Date.now() + 20, () => new Promise(() => {})), /预算/);
    });
    assert.equal(await scheduler.run(async () => 'next file', Date.now() + 1000), 'next file');
});
