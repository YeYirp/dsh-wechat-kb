import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalEmbedding } from './local-embedding.js';

async function until(condition, limit = 5000) {
    const deadline = Date.now() + limit;
    while (!condition()) {
        assert.ok(Date.now() < deadline, '状态切换超时');
        await delay(15);
    }
}

async function fixture(t, options) {
    const cacheDir = await mkdtemp(join(tmpdir(), 'dsh-e5-test-'));
    const backend = createLocalEmbedding({ cacheDir, ...options });
    t.after(async () => {
        backend.dispose();
        await rm(cacheDir, { recursive: true, force: true });
    });
    return { cacheDir, backend };
}

test('冷启动期间不外发正文、两个下载源都试、校验不过就失败并冷却', async (t) => {
    const attempts = [];
    const { cacheDir, backend } = await fixture(t, {
        fetchModel: async (url, options) => {
            attempts.push({ url, options });
            return new Response(new Uint8Array(443)); // 大小对、SHA-256 故意不对
        },
    });
    assert.match(backend.modelId, /Xenova\/multilingual-e5-small@[0-9a-f]{40}/);
    assert.equal(backend.getStatus().state, 'idle');
    assert.equal(await backend.embed(['query: personal text']), null);
    backend.start();
    assert.equal(await backend.embed(['passage: private document']), null);
    assert.equal(backend.getStatus().state, 'preparing');
    await until(() => backend.getStatus().state === 'unavailable');
    assert.equal(backend.getStatus().failure, 'model_download');
    assert.deepEqual(attempts.map(({ url }) => new URL(url).host), ['huggingface.co', 'hf-mirror.com']);
    for (const { url, options } of attempts) {
        assert.match(url, /\/Xenova\/multilingual-e5-small\/resolve\/[0-9a-f]{40}\/tokenizer_config\.json$/);
        assert.equal(options.method, 'GET');
        assert.equal(options.credentials, 'omit');
        assert.equal(options.body, undefined);
        assert.equal(options.headers, undefined);
    }
    assert.equal(await backend.embed(['query: retry inside cooldown']), null);
    assert.equal(attempts.length, 2);
    assert.deepEqual((await readdir(cacheDir, { recursive: true })).filter((name) => /\.json|\.part/.test(name)), []);
});

test('dispose 会中止准备、不留重试，非法输入不外发', async (t) => {
    let networkCount = 0;
    let aborted = false;
    const { backend } = await fixture(t, {
        fetchModel: (_, { signal }) => new Promise((_, reject) => {
            networkCount += 1;
            signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
        }),
    });
    assert.deepEqual(await backend.embed([]), []);
    assert.equal(await backend.embed([undefined]), null);
    assert.equal(await backend.embed(['']), null);
    assert.equal(backend.getStatus().state, 'idle');
    backend.start();
    await until(() => networkCount === 1);
    backend.dispose();
    assert.equal(backend.getStatus().state, 'disposed');
    assert.equal(aborted, true);
    assert.equal(await backend.embed(['query: ignored']), null);
    assert.equal(networkCount, 1);
});

// 需要真实模型时才跑：默认测试不做大下载，也不伪造成功的向量。
const realCache = process.env.DSH_E5_TEST_CACHE;
test('真实 multilingual E5 向量归一化，且中文、越南语相关段落排在无关文本前面', { skip: !realCache, timeout: 330_000 }, async (t) => {
    const backend = createLocalEmbedding({ cacheDir: realCache });
    t.after(() => backend.dispose());
    backend.start();
    await until(() => backend.getStatus().state !== 'preparing', 310_000);
    assert.equal(backend.getStatus().state, 'ready', JSON.stringify(backend.getStatus()));
    const vectors = await backend.embed([
        'query: How do I reset the Wi-Fi password?',
        'passage: 请打开路由器管理页面，然后重置无线网络密码。',
        'passage: 这家餐厅供应新鲜的海鲜和手工甜点。',
        'passage: Để đặt lại mật khẩu Wi-Fi, mở trang cài đặt bộ định tuyến.',
    ]);
    assert.equal(vectors?.length, 4);
    for (const vector of vectors) {
        assert.equal(vector.length, 384);
        assert.ok(Math.abs(Math.hypot(...vector) - 1) < 1e-6);
    }
    const similar = (a, b) => a.reduce((sum, value, index) => sum + value * b[index], 0);
    const [query, chinese, irrelevant, vietnamese] = vectors;
    assert.ok(similar(query, chinese) > similar(query, irrelevant) + 0.08);
    assert.ok(similar(query, vietnamese) > similar(query, irrelevant) + 0.08);
});
