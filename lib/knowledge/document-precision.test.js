import test from 'node:test';
import assert from 'node:assert/strict';
import {extractTextFromBuffer} from './file-import.js';
test('whole PDF precision returns bounded text with parser provenance without image OCR', async()=>{
 let images=0;
 const r=await extractTextFromBuffer(Buffer.from('fixture'),'test.pdf',{recognizeDocument:async()=> '精确表格：厚度 10mm，气压 8bar',recognizeImage:async()=>{images++;return 'unused'}});
 assert.equal(r.kind,'pdf');assert.equal(r.parser,'mineru-precision');assert.match(r.text,/10mm/);assert.equal(images,0);
});
test('text files keep local route even with token configured', async()=>{
 const r=await extractTextFromBuffer(Buffer.from('本地资料'),'test.txt',{recognizeDocument:async()=>{throw Error('must not call')}});
 assert.equal(r.text,'本地资料');
});
