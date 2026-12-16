import { createHash } from 'node:crypto';

const MAX_BLOCK_CHARS = 1000;
const MIN_SPLIT = 500;
const BLOCK_KINDS = new Set(['heading', 'paragraph', 'table', 'ocr']);
const NAMED_ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&', nbsp: ' ' };

export function normalizeBlockText(text) {
    return String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
}

export function decodeStructureEntities(value) {
    return value.replace(/&(lt|gt|quot|apos|amp|nbsp|#x[\da-f]+|#\d+);/gi, (match, entity) => {
        if (entity[0] !== '#') return NAMED_ENTITIES[entity] ?? match;
        const code = /^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
        return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
    });
}

function pipeCells(line) {
    const cells = line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/);
    return cells.map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

function tableRow(cells, extra) {
    return { kind: 'table', text: cells.join('\t'), cells, ...extra };
}

function* markdownBlocks(content) {
    let kind = 'paragraph';
    let page;
    let fence = '';
    let pending = [];
    const flush = () => {
        if (!pending.length) return;
        const text = pending.join('\n');
        pending = [];
        return { kind, text, page };
    };
    const pages = content.replace(/\r\n?/g, '\n').split('\f');
    for (let p = 0; p < pages.length; p++) {
        if (pages.length > 1) page = p + 1;
        const lines = pages[p].split('\n');
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const trimmed = line.trim();
            const fenceMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
            if (fence) {
                pending.push(line);
                if (fenceMatch?.[1][0] === fence[0] && fenceMatch[1].length >= fence.length && !fenceMatch[2].trim()) {
                    fence = '';
                    if (pending.length) yield flush();
                }
                continue;
            }
            const pageTag = /^<!--\s*page\s*[:=]\s*(\d+)\s*-->$/i.exec(trimmed);
            if (pageTag && Number.isSafeInteger(Number(pageTag[1])) && Number(pageTag[1]) > 0) {
                if (pending.length) yield flush();
                page = Number(pageTag[1]);
                kind = 'paragraph';
                continue;
            }
            if (fenceMatch) {
                if (pending.length) yield flush();
                fence = fenceMatch[1];
                pending.push(line);
                continue;
            }
            if (!trimmed) {
                if (pending.length) yield flush();
                continue;
            }
            const heading = /^[ ]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
            const underline = !heading && /^[ ]{0,3}(=+|-+)[ \t]*$/.exec(lines[i + 1] ?? '');
            if (heading || (underline && !pending.length && !/^[-*+>|]/.test(trimmed))) {
                if (pending.length) yield flush();
                kind = 'paragraph';
                yield { kind: 'heading', text: heading ? heading[2] : trimmed, level: heading ? heading[1].length : underline[1][0] === '=' ? 1 : 2, page };
                if (!heading) i++;
                continue;
            }
            if (trimmed === '【图内文字】') {
                if (pending.length) yield flush();
                kind = 'ocr';
                continue;
            }
            const separator = lines[i + 1];
            if (kind !== 'ocr' && trimmed.includes('|') && separator?.includes('|') && pipeCells(separator).every((cell) => /^:?-{3,}:?$/.test(cell))) {
                if (pending.length) yield flush();
                const columnHeaders = pipeCells(line);
                yield tableRow(columnHeaders, { page, header: true });
                i++; // alignment/separator line has no source values
                while (lines[i + 1]?.trim().includes('|')) yield tableRow(pipeCells(lines[++i]), { page, columnHeaders });
                continue;
            }
            // MinerU emits HTML for some tables. Preserve source row/cell order; no layout inference.
            if (kind !== 'ocr' && /^<table\b/i.test(trimmed)) {
                let end = i;
                while (end < lines.length && !/<\/table\s*>/i.test(lines[end])) {
                    end++;
                    if (/^\s*<table\b/i.test(lines[end] ?? '')) break;
                }
                if (end < lines.length && /<\/table\s*>/i.test(lines[end]) && (end === i || !/^\s*<table\b/i.test(lines[end]))) {
                    const table = lines.slice(i, end + 1).join('\n');
                    const rows = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)].map((row) => {
                        const cells = [...row[1].matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)];
                        return tableRow(cells.map((cell) => decodeStructureEntities(cell[2].replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '').trim())), { page, ...(cells.some((cell) => cell[1].toLowerCase() === 'th') ? { header: true } : {}) });
                    }).filter((row) => row.cells.some(Boolean));
                    if (rows.length) {
                        if (pending.length) yield flush();
                        let columnHeaders;
                        for (const row of rows) {
                            if (row.header) columnHeaders = row.cells;
                            yield row.header ? row : { ...row, columnHeaders };
                        }
                        i = end;
                        // Text following the closing tag is not part of the table.
                        const tail = lines[end].split(/<\/table\s*>/i).slice(1).join('</table>').trim();
                        if (tail) pending.push(tail);
                        continue;
                    }
                }
            }
            if (kind !== 'ocr' && line.includes('\t') && line.trim().includes('\t')) {
                if (pending.length) yield flush();
                yield tableRow(line.split('\t').map((cell) => cell.trim()), { page });
                continue;
            }
            pending.push(line);
        }
        if (pending.length) yield flush();
        kind = 'paragraph';
    }
}

function* splitBlock(text) {
    let remainder = text;
    while (remainder.length > MAX_BLOCK_CHARS) {
        let end = MAX_BLOCK_CHARS;
        const preferred = remainder.slice(MIN_SPLIT, end);
        // Prefer a paragraph/line break, then a sentence or word boundary. CJK without
        // punctuation falls back to a code-point-safe cut rather than an unbounded chunk.
        const boundary = Math.max(preferred.lastIndexOf('\n'), preferred.search(/[。！？.!?](?:\s|$)[^。！？.!?]*$/u));
        const word = preferred.search(/\s\S*$/u);
        if (boundary >= 0) end = MIN_SPLIT + boundary + 1;
        else if (word >= 0) end = MIN_SPLIT + word + 1;
        if (/[\uD800-\uDBFF]/.test(remainder[end - 1])) end--;
        yield remainder.slice(0, end).trim();
        remainder = remainder.slice(end).trimStart();
    }
    if (remainder) yield remainder;
}

/**
 * Build bounded, source-ordered segments from text/Markdown or semantic parser descriptors.
 * IDs are local to a document, deterministic, and not tied to the overall block position.
 * An equal duplicate gets an occurrence suffix; unrelated edits cannot renumber other blocks.
 */
export function buildKnowledgeBlocks(content) {
    const rawBlocks = Array.isArray(content) ? content : markdownBlocks(typeof content === 'string' ? content : '');
    const result = [];
    const headings = [];
    const duplicates = new Map();
    for (const raw of rawBlocks) {
        if (!raw || typeof raw.text !== 'string') continue;
        const text = normalizeBlockText(raw.text);
        if (!text) continue;
        const kind = BLOCK_KINDS.has(raw.kind) ? raw.kind : 'paragraph';
        const level = kind === 'heading' ? Math.max(1, Math.min(9, Number.isSafeInteger(raw.level) ? raw.level : 1)) : undefined;
        if (level) {
            while (headings.length && headings.at(-1).level >= level) headings.pop();
            headings.push({ level, text: text.slice(0, MAX_BLOCK_CHARS) });
        }
        const sectionPath = Array.isArray(raw.sectionPath) ? raw.sectionPath.filter((part) => typeof part === 'string' && part.trim()).slice(0, 9) : headings.map((entry) => entry.text);
        const page = Number.isSafeInteger(raw.page) && raw.page > 0 ? raw.page : undefined;
        const metadata = {
            ...(page ? { page } : {}),
            ...(level ? { level } : {}),
            ...(raw.header === true && kind === 'table' ? { header: true } : {}),
            ...(kind === 'table' && text.length <= MAX_BLOCK_CHARS && Array.isArray(raw.cells) ? { cells: raw.cells.map((cell) => String(cell ?? '')) } : {}),
            ...(kind === 'table' && text.length <= MAX_BLOCK_CHARS && Array.isArray(raw.columnHeaders) && raw.columnHeaders.join('\t').length <= MAX_BLOCK_CHARS ? { columnHeaders: raw.columnHeaders.map((cell) => String(cell ?? '')) } : {}),
            ...(kind === 'ocr' && typeof raw.imageName === 'string' ? { imageName: raw.imageName } : {}),
            ...(kind === 'ocr' && typeof raw.imageKey === 'string' ? { imageKey: raw.imageKey } : {}),
            ...(kind === 'ocr' && typeof raw.imagePath === 'string' ? { imagePath: raw.imagePath } : {}),
            ...(kind === 'ocr' && typeof raw.ocrKind === 'string' ? { ocrKind: raw.ocrKind } : {}),
        };
        for (const part of splitBlock(text)) {
            // The optional upload path is a storage detail; adding it must not change identity.
            const identity = JSON.stringify([sectionPath, kind, page, level, metadata.header, metadata.cells, metadata.columnHeaders, metadata.imageKey ?? metadata.imageName, metadata.ocrKind, part]);
            const hash = createHash('sha256').update(identity).digest('hex').slice(0, 24);
            const occurrence = (duplicates.get(hash) ?? 0) + 1;
            duplicates.set(hash, occurrence);
            result.push({ id: occurrence > 1 ? `${hash}-${occurrence}` : hash, text: part, sectionPath, kind, ...metadata });
        }
    }
    return result;
}
