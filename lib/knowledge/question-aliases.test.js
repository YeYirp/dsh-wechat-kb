import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALIAS_SUFFIX, readQuestionAliases } from './question-aliases.js';

test('reads three to five curated aliases only from a bounded, matching companion', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'kb-aliases-'));
    try {
        const doc = join(temp, '设备.pdf');
        const alias = doc + ALIAS_SUFFIX;
        assert.deepEqual(await readQuestionAliases(doc), []);
        const questions = ['换镜片怎么做', '怎么更换镜片', ' 镜片拆装流程 '];
        await writeFile(alias, JSON.stringify({ questions }));
        assert.deepEqual(await readQuestionAliases(doc), questions.map(x => x.trim()));
        await writeFile(alias, JSON.stringify(['A', 'a', 'Ａ']));
        assert.deepEqual(await readQuestionAliases(doc), []);
        await writeFile(alias, ' '.repeat(16_385));
        assert.deepEqual(await readQuestionAliases(doc), []);
    } finally {
        await rm(temp, { recursive: true, force: true });
    }
});
