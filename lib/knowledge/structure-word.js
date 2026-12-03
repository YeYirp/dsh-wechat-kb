import { posix } from 'node:path';
import { decodeStructureEntities, normalizeBlockText } from './structure.js';

const WORD_NS = /^(?:http:\/\/schemas\.openxmlformats\.org\/wordprocessingml\/2006\/main|http:\/\/purl\.oclc\.org\/ooxml\/wordprocessingml\/main)$/;
const REL_NS = /^(?:http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships|http:\/\/purl\.oclc\.org\/ooxml\/officeDocument\/relationships)$/;
const DRAWING_NS = /^(?:http:\/\/schemas\.openxmlformats\.org\/drawingml\/2006\/main|http:\/\/purl\.oclc\.org\/ooxml\/drawingml\/main)$/;
const VML_NS = 'urn:schemas-microsoft-com:vml';
const BUILTIN_NS = new Map([['w', 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'], ['r', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'], ['a', 'http://schemas.openxmlformats.org/drawingml/2006/main'], ['v', VML_NS]]);

function nameOf(name, bindings, attribute = false) {
    const colon = name.indexOf(':');
    const local = colon < 0 ? name : name.slice(colon + 1);
    const ns = colon < 0 ? (attribute ? undefined : bindings.get('')) : bindings.get(name.slice(0, colon));
    if (WORD_NS.test(ns)) return `w:${local}`;
    if (REL_NS.test(ns)) return `r:${local}`;
    if (DRAWING_NS.test(ns)) return `a:${local}`;
    if (ns === VML_NS) return `v:${local}`;
    return local;
}

/** Small, non-expanding OOXML reader. This never fetches external resources or resolves DTDs. */
function* xmlEvents(xml) {
    const stack = [{ bindings: BUILTIN_NS }];
    const pattern = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[^?]*(?:\?(?!>)[^?]*)*\?>|<\/?[^<>"']*(?:"[^"]*"[^<>"']*|'[^']*'[^<>"']*)*>|[^<]+/g;
    for (const match of xml.matchAll(pattern)) {
        const token = match[0];
        if (match[1] !== undefined) yield { text: match[1] };
        else if (token[0] !== '<') yield { text: decodeStructureEntities(token) };
        else if (token.startsWith('</')) {
            if (stack.length <= 1) continue;
            const closed = stack.pop();
            yield { end: closed.name };
        } else if (!/^<[!?]/.test(token)) {
            const qname = /^<([^\s/>]+)/.exec(token)?.[1];
            if (!qname) continue;
            let { bindings } = stack.at(-1);
            const attributes = [...token.matchAll(/([^\s<>="'\/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)];
            for (const [, key, d, s] of attributes) {
                if (key === 'xmlns' || key.startsWith('xmlns:')) {
                    if (bindings === stack.at(-1).bindings) bindings = new Map(bindings);
                    bindings.set(key === 'xmlns' ? '' : key.slice(6), d ?? s);
                }
            }
            const name = nameOf(qname, bindings);
            const attrs = Object.create(null);
            for (const [, key, d, s] of attributes) attrs[nameOf(key, bindings, true)] = decodeStructureEntities(d ?? s);
            yield { start: name, attrs };
            if (/\/\s*>$/.test(token)) yield { end: name };
            else stack.push({ name, bindings });
        }
    }
}

function outlineLevel(value) {
    return /^[0-8]$/.test(value ?? '') ? Number(value) + 1 : value === '9' ? 0 : undefined;
}

function headingStyles(xml) {
    const styles = new Map();
    let current;
    let paragraphProperties = 0;
    for (const node of xmlEvents(xml)) {
        if (node.start === 'w:style' && node.attrs['w:type'] === 'paragraph') current = { id: node.attrs['w:styleId'] };
        else if (node.end === 'w:style' && current) {
            if (current.id) styles.set(current.id, current);
            current = undefined;
        } else if (current) {
            if (node.start === 'w:pPr') paragraphProperties++;
            else if (node.end === 'w:pPr') paragraphProperties--;
            else if (node.start === 'w:basedOn') current.basedOn = node.attrs['w:val'];
            else if (node.start === 'w:name') current.name = node.attrs['w:val'];
            else if (node.start === 'w:outlineLvl' && paragraphProperties) current.level = outlineLevel(node.attrs['w:val']);
        }
    }
    return (id) => {
        const visited = new Set();
        while (id && !visited.has(id)) {
            const entry = styles.get(id);
            if (entry?.level !== undefined) return entry.level;
            for (const value of [id, entry?.name]) {
                const named = /^(?:heading|标题)\s*([1-9])$/i.exec(value ?? '');
                if (named) return Number(named[1]);
            }
            visited.add(id);
            id = entry?.basedOn;
        }
    };
}

function imageRelations(xml) {
    const paths = new Map();
    for (const node of xmlEvents(xml)) {
        if (node.start !== 'Relationship') continue;
        const { Id, Type, Target, TargetMode } = node.attrs;
        if (!Id || !Type?.endsWith('/image') || !Target || String(TargetMode).toLowerCase() === 'external') continue;
        let target;
        try { target = decodeURIComponent(Target); } catch { continue; }
        if (/[\\#?\x00-\x1f]/.test(target) || /^[a-z]+:/i.test(target)) continue;
        const path = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join('word', target));
        // References can only resolve to local ZIP entries; no filesystem access.
        if (path.startsWith('word/media/')) paths.set(Id, path);
    }
    return paths;
}

/** Parse Word's main document in source order, including paragraph styles and table rows. */
export function parseWordStructure(files) {
    const part = (name) => files.get(name)?.toString('utf8') ?? '';
    const document = part('word/document.xml');
    if (!document) throw new Error('Word 文档缺少正文（word/document.xml）');
    const levelForStyle = headingStyles(part('word/styles.xml'));
    const relations = imageRelations(part('word/_rels/document.xml.rels'));
    const output = [];
    const stack = [];
    const paragraphs = [];
    const tables = [];
    const skipped = [];
    let body = false;
    for (const node of xmlEvents(document)) {
        const state = paragraphs.at(-1);
        const row = tables.at(-1)?.row;
        if (node.text !== undefined) {
            if (body && state && !skipped.length && stack.at(-1) === 'w:t') state.text.push(node.text);
            continue;
        }
        if (node.start) {
            const parent = stack.at(-1);
            stack.push(node.start);
            if (node.start === 'w:body') body = true;
            if (!body) continue;
            if (skipped.length || ['w:del', 'w:moveFrom', 'Fallback'].includes(node.start)) { skipped.push(node.start); continue; }
            if (node.start === 'w:p') paragraphs.push({ text: [], images: [] });
            else if (node.start === 'w:tbl') tables.push({ rows: [], parentCell: row?.cell });
            else if (node.start === 'w:tr' && tables.length) tables.at(-1).row = { cells: [], images: [] };
            else if (node.start === 'w:tc' && row) row.cell = { text: [], images: [], span: 1 };
            else if (node.start === 'w:gridSpan' && row?.cell && parent === 'w:tcPr') row.cell.span = Math.max(1, Math.min(100, Number.parseInt(node.attrs['w:val'], 10) || 1));
            else if (node.start === 'w:tblHeader' && row && parent === 'w:trPr') row.header = !/^(?:0|false|off)$/i.test(node.attrs['w:val'] ?? '');
            else if (state) {
                if (node.start === 'w:pStyle' && parent === 'w:pPr') state.style = node.attrs['w:val'];
                else if (node.start === 'w:outlineLvl' && parent === 'w:pPr') state.level = outlineLevel(node.attrs['w:val']);
                else if (node.start === 'w:tab' && parent === 'w:r') state.text.push('\t');
                else if (['w:br', 'w:cr'].includes(node.start) && parent === 'w:r') state.text.push('\n');
                else if (node.start === 'a:blip' || node.start === 'v:imagedata') {
                    const imageKey = relations.get(node.attrs['r:embed'] ?? node.attrs['r:id']);
                    if (imageKey && !state.images.includes(imageKey)) state.images.push(imageKey);
                }
            }
            continue;
        }
        if (node.end === 'w:body') body = false;
        stack.pop();
        if (!body) continue;
        if (skipped.length) { skipped.pop(); continue; }
        if (node.end === 'w:p' && state) {
            paragraphs.pop();
            const text = normalizeBlockText(state.text.join(''));
            const level = state.level ?? levelForStyle(state.style);
            if (row?.cell) {
                if (text) row.cell.text.push(text.replace(/[\t\n]/g, ' '));
                row.cell.images.push(...state.images);
            } else {
                if (text) output.push(level ? { kind: 'heading', text, level } : { kind: 'paragraph', text });
                for (const imageKey of state.images) output.push({ imageKey });
            }
        } else if (node.end === 'w:tc' && row?.cell) {
            row.cells.push(row.cell.text.join(' '), ...Array(row.cell.span - 1).fill(''));
            row.images.push(...row.cell.images);
            row.cell = undefined;
        } else if (node.end === 'w:tr' && row) {
            const table = tables.at(-1);
            if (row.cells.some(Boolean)) {
                if (row.header) table.columnHeaders = row.cells;
                table.rows.push({ kind: 'table', text: row.cells.join('\t'), cells: row.cells, header: row.header, columnHeaders: row.header ? undefined : table.columnHeaders });
            }
            for (const imageKey of new Set(row.images)) tables.at(-1).rows.push({ imageKey });
            tables.at(-1).row = undefined;
        } else if (node.end === 'w:tbl' && tables.length) {
            const { rows, parentCell } = tables.pop();
            // Nested tables are preserved as text within their containing cell.
            if (parentCell) {
                for (const entry of rows) {
                    if (entry.imageKey) parentCell.images.push(entry.imageKey);
                    else parentCell.text.push(entry.cells.join(' '));
                }
            } else output.push(...rows);
        }
    }
    return output;
}
