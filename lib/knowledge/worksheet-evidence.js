// Only parse persisted Excel TSV with a recognized table layout and explicit units.
const NUMBER = /^\d+(?:\.\d+)?$/u;
const POWER = /(?<![\d.])(\d+(?:\.\d+)?)\s*(kw|w)(?![a-z])/giu;
const CORE = /(?<![\d.])(\d+(?:\.\d+)?)\s*(?:um|μm|微米)(?![a-z])/giu;
const MATERIAL_HEADER = /^材料(?:\/material)?$/u;
const THICKNESS_HEADER = /^(?:材料厚度|厚度(?:\/thickness)?|thickness)\s*[([]\s*(?:mm|毫米)\s*[)\]]$/u;
const POWER_HEADER = /^(?:切割功率|功率|power)\s*[([]\s*(?:w|瓦)\s*[)\]]$/u;
const SPEED_HEADER = /^(?:切割速度(?:\/speed)?|速度|(?:cutting\s+)?speed)\s*[([]\s*(?:m\s*\/\s*min|米\s*\/\s*分(?:钟)?)\s*[)\]]$/u;
const GAS_TOKEN = /氧气|氮气|空气|超净切割|\boxygen\b|\bnitrogen\b|\bair\b|\bo2\b|\bn2\b/giu;
const fold = (text) => text.normalize('NFKC').toLowerCase();
const at = (cells, i) => cells[i] ?? '';
const markdown = (cells) => `| ${cells.map((cell) => cell.replace(/\|/g, '\\|')).join(' | ')} |`;
const asWatts = ([, magnitude, unit]) => Number(magnitude) * (unit === 'kw' ? 1000 : 1);
const numeric = (cell) => NUMBER.test(fold(cell)) && Number.isFinite(Number(fold(cell))) && Number(fold(cell)) > 0 ? Number(fold(cell)) : null;
const onePower = (text) => {
    const matches = [...fold(text).matchAll(POWER)];
    return matches.length === 1 ? asWatts(matches[0]) : null;
};
const materialIn = (text) => {
    const stainless = /不锈钢|stainless\s+steel|^ss\s*\(sus\d+\)/iu.test(text);
    const carbon = /碳钢|(?:carbon|mild)\s+steel|^ms\s*\(q\d+[a-z]?\)/iu.test(text);
    return stainless === carbon ? null : stainless ? 'stainless' : 'carbon';
};
const gasName = (token) => ({ 氧气: 'oxygen', o2: 'oxygen', 氮气: 'nitrogen', n2: 'nitrogen', 空气: 'air' }[token] ?? token);
const gasNames = (text) => [...fold(text).matchAll(GAS_TOKEN)].map(([token]) => gasName(token));
const gasIn = (text) => {
    const folded = fold(text);
    const matches = [...folded.matchAll(GAS_TOKEN)];
    const names = [...new Set(matches.map(([token]) => gasName(token)))];
    if (names.length <= 1) return names[0];
    if (matches.length !== 2) return null;
    const connector = folded.slice(matches[0].index + matches[0][0].length, matches[1].index).trim();
    const joiner = /^(?:[&+]|混合|mixed)$/u.test(connector) ? '&' : /^(?:\/|或|or)$/u.test(connector) ? '/' : null;
    return joiner ? names.sort().join(joiner) : null;
};
const coreIn = (text) => {
    const sizes = [...new Set([...fold(text).matchAll(CORE)].map(([, size]) => Number(size)))];
    return sizes.length === 1 ? sizes[0] : null;
};
const tableColumns = (headers) => {
    const names = headers.map(fold);
    const thickness = names.findIndex((v) => THICKNESS_HEADER.test(v));
    const speed = names.findIndex((v) => SPEED_HEADER.test(v));
    const power = names.findIndex((v) => POWER_HEADER.test(v));
    const gas = names.findIndex((v) => /^(?:切割气体|辅助气体|气体|gas)$/u.test(v));
    return thickness >= 0 && speed >= 0 ? { thickness, speed, power, gas } : null;
};
const rowFits = (cells, header, columns) => cells.length <= header.length && numeric(at(cells, columns.thickness))
    && /^\d/u.test(fold(at(cells, columns.speed))) && header.every((name, index) => name || !cells[index]);
const padded = (cells, length) => Array.from({ length }, (_, index) => at(cells, index));

function materialTableRows(sheet, lines, sheetIndex) {
    const rows = [];
    let caption, nominalPower, coreSize, columns, header, materialLabel, gasLabel, setting, block = 0;
    let explicitGas = false;
    for (const line of lines) {
        const cells = line.split('\t').map((cell) => cell.trim());
        const opticalModel = cells.find((cell) => /^RFL-\d+(?:S)?\(\d+(?:\.\d+)?u\)$/iu.test(fold(cell)));
        const namedPower = /切割参数表/u.test(line) && cells.length === 1 ? onePower(line) : null;
        if (opticalModel && cells.includes('切割头光学配比')) {
            caption = cells.filter(Boolean).join('｜');
            nominalPower = Number(/^rfl-(\d+)/u.exec(fold(opticalModel))[1]);
            const sheetPower = onePower(sheet);
            if (sheetPower && sheetPower !== nominalPower) nominalPower = null;
            coreSize = coreIn(sheet);
            const modelCore = Number(/\((\d+(?:\.\d+)?)u\)$/u.exec(fold(opticalModel))[1]);
            if (coreSize !== modelCore) nominalPower = null;
            explicitGas = true;
            columns = null;
        } else if (namedPower) {
            caption = cells[0]; nominalPower = namedPower;
            const sheetPower = onePower(sheet);
            if (sheetPower && sheetPower !== nominalPower) nominalPower = null;
            coreSize = coreIn(`${sheet} ${caption}`);
            explicitGas = false;
            columns = null;
        } else if (nominalPower && MATERIAL_HEADER.test(fold(cells[0]))) {
            const parsed = tableColumns(cells);
            columns = parsed?.thickness > 0 && (explicitGas ? parsed.gas >= 0 && parsed.power >= 0 : parsed.gas < 0) ? parsed : null;
            header = cells;
            materialLabel = gasLabel = setting = undefined;
            block++;
        } else if (columns && line.trim()) {
            if (cells[0]) {
                materialLabel = cells[0];
                gasLabel = setting = undefined;
                block++;
            } else if (cells[columns.gas]) {
                // A gas change starts a new condition; an empty power cannot cross that boundary.
                setting = undefined;
                block++;
            }
            if (!rowFits(cells, header, columns)) {
                // Annotated thicknesses are never numerical matches. Keep a valid table
                // state across such rows, but never across prose or an unknown format.
                if (!/^\d/u.test(fold(at(cells, columns.thickness))) || cells.length > header.length) {
                    columns = null;
                    materialLabel = gasLabel = setting = undefined;
                    continue;
                }
            }
            const material = materialLabel && materialIn(materialLabel);
            if (!material) continue;
            if (explicitGas) {
                if (cells[columns.gas]) gasLabel = cells[columns.gas];
                if (cells[columns.power]) setting = cells[columns.power];
            } else {
                gasLabel = materialLabel;
                // The older workbook writes every power value; never carry this column.
                setting = columns.power >= 0 ? cells[columns.power] : undefined;
            }
            const pressureGas = header.map(fold).filter((value) => /气压/u.test(value)).flatMap(gasNames);
            const gas = gasIn(gasLabel ?? '') ?? (!explicitGas && !gasNames(gasLabel ?? '').length && pressureGas.length === 1 ? pressureGas[0] : null);
            if (!gas || (!explicitGas && pressureGas.some((value) => value !== gas)) || !rowFits(cells, header, columns)) continue;
            const raw = padded(cells, header.length);
            if (!explicitGas) raw[0] = materialLabel;
            const merged = explicitGas ? [!cells[0] && `${header[0]}：${materialLabel}`,
                !cells[columns.gas] && `${header[columns.gas]}：${gasLabel}`,
                !cells[columns.power] && setting && `${header[columns.power]}：${setting}`].filter(Boolean).join('｜') : '';
            rows.push({ sheet, sheetIndex, caption, coreSize, power: nominalPower, setting: columns.power >= 0 ? numeric(setting ?? '') : nominalPower,
                thickness: numeric(cells[columns.thickness]), material, materialLabel, gas, gasLabel, block, header, cells: raw, merged });
        }
    }
    // In these sheets, the original color identifying sample settings is not retained in TSV.
    const note = explicitGas ? lines.find((line) => /^备注：表中红标参数/u.test(line)) : undefined;
    if (note) for (const row of rows) row.note = note;
    return rows;
}

function internalTableRows(sheet, lines, sheetIndex) {
    const power = onePower(sheet);
    const device = lines[0]?.split('\t').map((cell) => cell.trim()).filter(Boolean);
    if (!/^\s*\d+\s*w(?:\s*\(\d+\))?\s*$/iu.test(fold(sheet)) || device?.[0] !== '测试设备规格' || device.length < 2) return [];
    const caption = device.join('｜');
    const rows = [];
    let header, label, block = 0;
    for (const line of lines.slice(1)) {
        if (!line.trim()) continue;
        const cells = line.split('\t').map((cell) => cell.trim());
        const names = cells.map(fold);
        if ((!cells[0] || THICKNESS_HEADER.test(names[0])) && names.some((v) => POWER_HEADER.test(v)) && names.some((v) => SPEED_HEADER.test(v))) {
            header = cells;
            label = undefined;
            block++;
            continue;
        }
        if (!header) continue;
        if (!cells[0] || THICKNESS_HEADER.test(names[0]) || cells.length === 1) {
            const labelIndex = cells[0] && !THICKNESS_HEADER.test(names[0]) ? 0 : 1;
            const newLabel = cells[labelIndex];
            if (label || !newLabel || !materialIn(newLabel) || gasNames(newLabel).length !== 1 || /红色|标红|红标|colour|color/iu.test(newLabel)) {
                header = label = undefined;
                continue;
            }
            // Some workbooks split the thickness header and optional extra column names
            // across the label line. Resolve only non-conflicting, explicitly named columns.
            const next = padded(header, Math.max(header.length, cells.length));
            if (THICKNESS_HEADER.test(names[0])) next[0] = cells[0];
            if (cells.slice(2).some((cell, index) => cell && next[index + 2] && cell !== next[index + 2])) {
                header = undefined;
                continue;
            }
            for (let i = 2; i < cells.length; i++) if (cells[i]) next[i] = cells[i];
            header = next;
            label = newLabel;
            continue;
        }
        const columns = tableColumns(header);
        if (!label || columns?.thickness !== 0 || !rowFits(cells, header, columns)) {
            if (!/^\d/u.test(names[0])) header = label = undefined;
            continue;
        }
        const setting = numeric(at(cells, columns.power));
        if (!setting) continue; // Parenthesized, ranged, or missing powers are not single settings.
        rows.push({ sheet, sheetIndex, caption, condition: label, coreSize: coreIn(`${sheet} ${caption}`), power, setting, thickness: numeric(cells[0]),
            material: materialIn(label), materialLabel: label, gas: gasIn(label), gasLabel: label, block, header, cells: padded(cells, header.length) });
    }
    return rows;
}

export function cuttingWorksheetRows(content, documentId = '') {
    if (typeof content !== 'string') return [];
    const originalPreviewUrl = /^https?:\/\//i.test(documentId) ? documentId : undefined;
    return content.split(/^## 工作表[：:][ \t]*/mu).slice(1).flatMap((section, sheetIndex) => {
        const [sheet, ...lines] = section.split(/\r?\n/);
        return [...materialTableRows(sheet, lines, sheetIndex), ...internalTableRows(sheet, lines, sheetIndex)].map((row) => ({ ...row, originalPreviewUrl }));
    });
}

// A sole trailing unit does not make the end of a range a single query value.
const isSingleQuantity = (text, match) => !/\d\s*(?:[-–—~～至到/]|\bto\b)\s*$/u.test(text.slice(0, match.index));

export function cuttingWorksheetEvidence(documents, question, exactEvidence, limit) {
    const query = fold(question);
    const powers = [...query.matchAll(POWER)];
    const thicknessMatches = [...query.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)\s*(?:mm|毫米)(?![a-z])/giu)];
    const cores = [...query.matchAll(CORE)];
    const material = materialIn(query);
    if (!material || powers.length !== 1 || thicknessMatches.length !== 1 || cores.length > 1
        || ![...powers, ...thicknessMatches, ...cores].every((match) => isSingleQuantity(query, match))
        || !/切割|cutting/u.test(query) || !/参数|settings|parameters/u.test(query)) return [];
    const power = asWatts(powers[0]);
    const requested = Number(thicknessMatches[0][1]);
    const gas = gasIn(query);
    if (gasNames(query).length && !gas) return [];
    const bevel = /坡口|bevel/u.test(query);
    const core = query.replace(POWER, '').replace(/\d+(?:\.\d+)?\s*(?:mm|毫米)/giu, '').replace(CORE, '').replace(GAS_TOKEN, '');
    if (/\b[a-z][a-z-]*\d+[a-z\d-]*\b/iu.test(core) || /(?:镀锌|铝|黄铜|铜|钛|[a-z]*\d+号钢)/iu.test(core)) return [];
    const coreSize = cores.length ? Number(cores[0][1]) : null;
    const focus = /正焦|负焦/u.exec(query)?.[0];
    const candidates = documents.flatMap((doc, docIndex) => (doc.worksheetRows ?? []).filter((row) => row.power === power && row.setting === power && row.material === material
        && (!gas || gas === row.gas) && (!coreSize || coreSize === row.coreSize) && (!focus || row.gasLabel.includes(focus))
        && (bevel ? /坡口|bevel/iu.test(`${row.sheet} ${row.caption}`) : !/坡口|bevel/iu.test(`${row.sheet} ${row.caption}`)))
        .map((row) => ({ doc, docIndex, row })));
    const exact = candidates.filter(({ row }) => row.thickness === requested);
    if (!exact.length && exactEvidence.some(({ snippet }) => /\n\|[^\n]*\|\n\|\s*-{3}/u.test(snippet))) return [];
    const groups = new Map();
    if (!exact.length) for (const item of candidates) {
        const { docIndex, row } = item;
        if (Math.abs(row.thickness - requested) > 2) continue;
        // A bracket must come from the same document, sheet, table block, and exact condition.
        const key = JSON.stringify([docIndex, row.sheetIndex, row.sheet, row.caption, row.block, row.header, row.materialLabel, row.gasLabel, row.setting, row.coreSize]);
        const group = groups.get(key) ?? {};
        const side = row.thickness < requested ? 'lower' : 'upper';
        const current = group[side];
        const distance = Math.abs(row.thickness - requested);
        if (!current || distance < current.distance) group[side] = { ...item, distance };
        else if (distance === current.distance && JSON.stringify(row.cells) !== JSON.stringify(current.row.cells)) current.ambiguous = true;
        groups.set(key, group);
    }
    const pairs = [...groups.values()].filter(({ lower, upper }) => lower && upper && !lower.ambiguous && !upper.ambiguous);
    const rowText = (row) => markdown(row.cells.map((cell, index) => /喷嘴|割嘴|nozzle/iu.test(row.header[index]) && /^(?:18|19|20)\d{2}-\d{2}-\d{2}(?:\s|$)/u.test(cell) ? '—（原单元格为日期格式，无法确认）' : cell));
    const table = (row, ...entries) => [markdown(row.header), markdown(row.header.map(() => '---')), ...entries.map(rowText)].join('\n');
    const make = (doc, row, snippet, entries, extra = {}) => ({ documentTitle: doc.title, source: doc.source,
        ...(row.originalPreviewUrl ? { originalPreviewUrl: row.originalPreviewUrl } : {}),
        snippet: [`工作表：${row.sheet}`, row.caption, row.condition, snippet, table(row, ...entries),
            ...entries.filter(({ merged }) => merged).map((entry) => `原表续行（${entry.cells[tableColumns(entry.header).thickness]} mm）沿用：${entry.merged}`), row.note].filter(Boolean).join('\n'),
        sectionPath: [`工作表：${row.sheet}`], images: [], videoUrls: [], score: 0.8, ...(row.originalPreviewUrl ? { originalPreviewUrl: row.originalPreviewUrl } : {}), ...extra });
    const hits = exact.length ? exact.map(({ doc, row }) => make(doc, row, '', [row]))
        : pairs.map(({ lower: { doc, row }, upper }) => make(doc, row, `【邻厚对照｜仅供参考】本表未列出同条件的 ${requested} mm 行。`, [row, upper.row],
            { referenceOnly: true, requestedThicknessMm: requested, referenceThicknessesMm: [row.thickness, upper.row.thickness] }));
    const seen = new Set();
    return hits.filter(({ snippet }) => !seen.has(snippet) && seen.add(snippet)).slice(0, limit);
}
