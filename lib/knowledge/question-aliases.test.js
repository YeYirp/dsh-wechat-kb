import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALIAS_SUFFIX, readQuestionAliases } from './question-aliases.js';

test('只认同目录、够数、去重后至少三条的附属问法文件', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'kb-aliases-'));
    try {
        const doc = join(temp, '设备.pdf');
        const alias = doc + ALIAS_SUFFIX;
        assert.deepEqual(await readQuestionAliases(doc), []);
        const questions = ['换镜片怎么做', '怎么更换镜片', ' 镜片拆装流程 '];
        await writeFile(alias, JSON.stringify({ questions }));
        assert.deepEqual(await readQuestionAliases(doc), questions.map((x) => x.trim()));
        await writeFile(alias, JSON.stringify(['A', 'a', 'Ａ']));
        assert.deepEqual(await readQuestionAliases(doc), []);
        await writeFile(alias, ' '.repeat(16_385));
        assert.deepEqual(await readQuestionAliases(doc), []);
    }
    finally {
        await rm(temp, { recursive: true, force: true });
    }
});

test('附属文件后缀固定为 .qa.json', () => {
    assert.equal(ALIAS_SUFFIX, '.qa.json');
});
