import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { documentVectorKeys, indexLocalDocumentVectors } from './hybrid-retrieval.js';
import {
    addLocalDocument,
    createLocalUserCategory,
    deleteLocalDocument,
    getLocalDocument,
    listLocalDocuments,
    listLocalSummaries,
    normalizeMarkdownSummary,
    replaceLocalDocumentContent,
    searchLocalKnowledge,
    tokenize,
    updateLocalDocumentMetadata,
} from './local-store.js';

async function withStore(action) {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-store-'));
    try {
        return await action(join(directory, 'knowledge.json'), directory);
    }
    finally {
        await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
}

const 数文件 = async (目录) => {
    try {
        const 条目 = await readdir(目录, { withFileTypes: true });
        let 总数 = 0;
        for (const 条 of 条目)
            总数 += 条.isDirectory() ? await 数文件(join(目录, 条.name)) : 1;
        return 总数;
    }
    catch {
        return 0;
    }
};

test('写入后可按中文与技术词检索，并返回带判定输入的证据片段', async () => {
    await withStore(async (storePath) => {
        await addLocalDocument(storePath, 'React Hooks 笔记', 'useEffect 用于处理组件渲染后的副作用，例如订阅和请求。', '课程笔记');
        const evidences = await searchLocalKnowledge(storePath, 'useEffect 有什么作用？', 5);
        assert.equal(evidences.length, 1);
        assert.equal(evidences[0].documentTitle, 'React Hooks 笔记');
        assert.match(evidences[0].snippet, /副作用/);
        assert.ok(Number.isFinite(evidences[0].coverage));
        assert.ok(Number.isFinite(evidences[0].matchedChars));
    });
});

test('自动摘要最多选 10 句、总共不超过 1000 字', async () => {
    await withStore(async (storePath) => {
        const 句 = [];
        for (let index = 1; index <= 30; index += 1)
            句.push(`这是第 ${index} 条用于验证摘要上限的知识点句子，长度足够且互不重复。`);
        const document = await addLocalDocument(storePath, '摘要上限', 句.join('\n'), '测试');
        const 条目 = document.summary.split('\n').filter((line) => line.startsWith('- '));
        assert.equal(条目.length, 10);
        assert.ok(条目.join('').length <= 1000);
        assert.equal(document.summarySource, 'extractive');
    });
});

test('检索结果不再带视频链接字段', async () => {
    await withStore(async (storePath) => {
        await addLocalDocument(storePath, '视频资料', '操作步骤见 https://www.youtube.com/watch?v=abc 以及 https://example.com/a.mp4 视频教程。', '测试');
        const evidences = await searchLocalKnowledge(storePath, '视频教程', 3);
        assert.ok(evidences.length >= 1);
        assert.equal(evidences.some((item) => 'videoUrls' in item), false);
    });
});

test('删除资料会连同向量、分块、原件和导入图片一起清掉，且不误删别的资料', async () => {
    await withStore(async (storePath) => {
        const backend = { modelId: 'test-model', embed: async (texts) => texts.map(() => Array(384).fill(0.1)) };
        const 向量根 = `${storePath}.hybrid/vectors`;

        const 保留 = await addLocalDocument(storePath, '保留资料', '这份资料要保留：切割速度 3000。', '测试');
        const 待删 = await addLocalDocument(storePath, '待删资料', '这份资料要删掉：切割速度 9999。', '测试');
        await indexLocalDocumentVectors(storePath, 保留, backend, new AbortController().signal);
        await indexLocalDocumentVectors(storePath, 待删, backend, new AbortController().signal);

        const 保留的键 = new Set(documentVectorKeys(保留));
        const 待删的键 = documentVectorKeys(待删);
        assert.ok(待删的键.length > 0);
        assert.equal(待删的键.some((key) => 保留的键.has(key)), false, '两份资料的向量 key 不该撞车');
        assert.equal(await 数文件(向量根), 保留的键.size + 待删的键.length);

        // 原件与导入图片
        const 原件名 = `${createHash('sha256').update('原件内容').digest('hex')}.pdf`;
        const 原件目录 = `${storePath}.originals`;
        await mkdir(原件目录, { recursive: true });
        await writeFile(join(原件目录, 原件名), '原件内容');
        const 图片目录 = join(storePath, '..', 'uploads', 'images');
        await mkdir(图片目录, { recursive: true });
        await writeFile(join(图片目录, 'shot.jpg'), 'fake jpeg');
        const 带文件 = await addLocalDocument(storePath, '带原件的资料', '这份资料带原件和图片：切割速度 8888。', '测试', [{ path: 'shot.jpg', mediaType: 'image/jpeg' }], {
            originalFile: { path: 原件名, name: '手册.pdf', size: 12, mediaType: 'application/pdf' },
        });

        const 删除结果 = await deleteLocalDocument(storePath, 待删.id);
        assert.equal(删除结果.title, '待删资料');
        assert.equal(await getLocalDocument(storePath, 待删.id), undefined);
        assert.equal(await 数文件(向量根), 保留的键.size, '被删资料的向量应当清干净，别人的要留下');

        await deleteLocalDocument(storePath, 带文件.id);
        assert.equal(existsSync(join(原件目录, 原件名)), false, '原件应当被删掉');
        assert.equal(existsSync(join(图片目录, 'shot.jpg')), false, '导入图片应当被删掉');

        assert.equal(await deleteLocalDocument(storePath, 待删.id), undefined, '重复删除返回 undefined');
        assert.equal((await listLocalDocuments(storePath)).items.length, 1);
    });
});

test('改摘要与分类不动正文，用户分类可以先建后用', async () => {
    await withStore(async (storePath) => {
        const document = await addLocalDocument(storePath, '考勤管理办法', '迟到三次罚款 30 元。', '测试');
        const 更新 = await updateLocalDocumentMetadata(storePath, document.id, { summary: '## 知识点摘要\n\n- 迟到三次罚 30 元。', summarySource: 'model', userCategory: '制度' });
        assert.equal(更新.summarySource, 'model');
        assert.equal(更新.userCategory, '制度');
        assert.equal((await getLocalDocument(storePath, document.id)).content, '迟到三次罚款 30 元。');
        assert.deepEqual(await createLocalUserCategory(storePath, '空分类'), ['制度', '空分类']);
        assert.equal((await listLocalSummaries(storePath, undefined, 10, '', '', '制度')).items.length, 1);
        await assert.rejects(() => createLocalUserCategory(storePath, '制度'), /已存在同名分类/);
    });
});

test('替换正文会重算摘要与分类', async () => {
    await withStore(async (storePath) => {
        const document = await addLocalDocument(storePath, '设备手册', '按住蓝色复位杆即可复位。', '测试');
        const 替换 = await replaceLocalDocumentContent(storePath, document.id, '按住绿色开关即可复位设备。');
        assert.match(替换.content, /绿色开关/);
        assert.match(替换.summary, /绿色开关/);
        assert.equal((await searchLocalKnowledge(storePath, '绿色开关复位', 3))[0]?.documentTitle, '设备手册');
    });
});

test('tokenize 与摘要规范化是纯函数', () => {
    assert.deepEqual(tokenize('TubePro 回原点'), ['tubepro', '回', '原', '点']);
    assert.equal(normalizeMarkdownSummary('普通一句话摘要'), '## 知识点摘要\n\n普通一句话摘要');
    assert.equal(normalizeMarkdownSummary('- 已经是列表'), '- 已经是列表');
    assert.equal(normalizeMarkdownSummary('   '), '');
});

test('原件链接只接受站内相对路径或 http(s)', async () => {
    await withStore(async (storePath) => {
        const 正常 = await addLocalDocument(storePath, '带链接', '正文内容足够长可以检索。', '测试', [], { originalLink: 'https://example.com/a.pdf' });
        assert.equal((await getLocalDocument(storePath, 正常.id)).originalLink, 'https://example.com/a.pdf');
        const 危险 = await addLocalDocument(storePath, '坏链接', '正文内容足够长可以检索。', '测试', [], { originalLink: 'file:///C:/secret.pdf' });
        assert.equal((await getLocalDocument(storePath, 危险.id)).originalLink, undefined);
        const 检索 = await searchLocalKnowledge(storePath, '正文内容足够长', 3);
        assert.equal(检索.find((item) => item.documentTitle === '带链接')?.originalLink, 'https://example.com/a.pdf');
    });
});

test('清单文件是 JSONL 索引加单条原文，不把整库塞进一个 JSON', async () => {
    await withStore(async (storePath) => {
        await addLocalDocument(storePath, '资料一', '第一份资料的正文内容。', '测试');
        await addLocalDocument(storePath, '资料二', '第二份资料的正文内容。', '测试');
        const 索引 = (await readFile(`${storePath}.index.jsonl`, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
        assert.equal(索引.length, 2);
        assert.deepEqual(索引.map((record) => record.sequence), [1, 2]);
        const 清单 = JSON.parse(await readFile(storePath, 'utf8'));
        assert.equal(清单.documentCount, 2);
    });
});
