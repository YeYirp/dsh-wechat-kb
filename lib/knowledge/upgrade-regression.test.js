import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseNumberRowSnippet, extractTerms, isCoverageHit, KNOWLEDGE_HIT_THRESHOLD, normalizeQuantities, standaloneNumbersIn } from './retrieval.js';

test('命中阈值保持 0.6：擦边的不算，标题正中算', () => {
    assert.equal(KNOWLEDGE_HIT_THRESHOLD, 0.6);
    assert.equal(isCoverageHit(0.5, 2, 0, true), false);
    assert.equal(isCoverageHit(0.5, 2, 1, true), true);
});

const content = [
    '## 工作表：8000W',
    '8000W',
    '材料厚度',
    '(mm)\t切割功率',
    '(W)\t切割气压',
    '(bar)\t割嘴型号\t切割速度',
    '(m/min)\t坡口速度',
    '(m/min)',
    'Mild Steel中碳钢 氧气',
    '1\t3000\t1.5\tD1.2\t5.5--7\t4.2--5.5',
    '2\t3000\t1.3\tD1.2\t5--6\t4--4.8',
    '3\t3000\t1\tD1.2\t4--4.5\t3.1--3.5',
    '## 工作表：40000W-坡口',
    '材料厚度\t速度\t气压',
    '3\t999\t999',
].join('\n');

test('参数表题：完整表头、单位、材料和目标行一起给，不串到别的表', () => {
    const question = '8000W 切管机 3mm 坡口速度';
    const out = chooseNumberRowSnippet(content, standaloneNumbersIn(normalizeQuantities(question)), 800, extractTerms(question));
    assert.match(out, /坡口速度/);
    assert.match(out, /m\/min/);
    assert.match(out, /中碳钢/);
    assert.match(out, /3\t3000\t1\tD1.2\t4--4.5\t3.1--3.5/);
    assert.doesNotMatch(out, /999/);
});

test('问的功率在文档里没有对应工作表时，不拿别的表凑数', () => {
    const question = '12000W 3mm 切割速度';
    assert.equal(chooseNumberRowSnippet(content, standaloneNumbersIn(normalizeQuantities(question)), 800, extractTerms(question)), '');
});
