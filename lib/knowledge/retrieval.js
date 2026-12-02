/**
 * 纯本地检索文本处理：归一化、分词、停用词、条款切片、语种判断。
 *
 * 这里不访问网络、不调用模型，所有函数都可以单独跑单测。
 * 提问侧和资料侧必须共用同一套归一化（normalizeQuantities + extractTerms），
 * 只归一化一侧等于没做。
 */

/** 不参与打分的高频虚词/口语字。命中的二元词里只要含这些字就丢掉。 */
export const STOP_CHARS = new Set([
    ...'个这那我你他她它我们会样儿了吗呢吧啊呀哦嘛的之其于和与及或也就都还又很更最把被让给对从向在是为以所而但很太挺么怎什哪谁每各某此该些有没未不要想能可',
]);

/** 口语问句的“壳”：分词前先去掉，避免“怎么样 / 是不是”这类词吃掉召回。 */
export const QUESTION_SHELLS = [
    // 长的排前面：「怎么回事」要先整体去掉，否则先匹配到「怎么」会留下一个「回事」，
    // 它会跟着进覆盖率分母，把「寻边不准怎么回事」这类提问的覆盖率稀释掉。
    '怎么回事', '咋回事', '怎么样', '怎么办', '咋办', '怎么', '如何', '为什么',
    '是不是', '有没有', '会不会', '能不能', '可不可以', '多少', '什么', '请问',
    '帮我', '告诉我', '一下', '麻烦', '想问问', '问一下',
];

/** 数量词后面跟这些单位时，把中文数字换成阿拉伯数字，两侧一致。 */
const QUANTITY_UNITS = ['次', '天', '周', '月', '年', '小时', '分钟', '元', '个', '条', '份', '张', '名', '人', '点', '分', '秒', '岁', '级', '楼', '号', '页', '遍', '趟', '台', '件', '项', '家', '位', '只', '本', '辆', '瓶', '包', '盒', '箱', '套', '双', '斤', '克', '公斤', '米', '公里', '升', '度', '倍', '成', '折', '期', '届', '班'];

const CHINESE_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CHINESE_UNITS = { 十: 10, 百: 100, 千: 1000, 万: 10000 };

/** 全角字母数字和常见标点转半角，避免同一句话出现两套字符。 */
export function normalizeWidth(text) {
    return String(text ?? '')
        .replace(/[\uFF01-\uFF5E]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
        .replace(/\u3000/g, ' ');
}

/** 纯函数：中文数字转阿拉伯数字；无法解析时返回 NaN。 */
export function chineseNumberToArabic(text) {
    const value = String(text ?? '').trim();
    if (!value || !/^[零〇一二两三四五六七八九十百千万]+$/.test(value))
        return Number.NaN;
    let total = 0;
    let section = 0;
    let number = 0;
    for (const char of value) {
        if (char in CHINESE_DIGITS) {
            number = CHINESE_DIGITS[char];
            continue;
        }
        const unit = CHINESE_UNITS[char];
        if (unit === undefined)
            return Number.NaN;
        if (unit === 10000) {
            section = (section + number) * unit;
            total += section;
            section = 0;
        }
        else {
            section += (number || 1) * unit;
        }
        number = 0;
    }
    return total + section + number;
}

/**
 * 纯函数：数字与中文数量词归一。
 * 三次 ↔ 3次；三十 ↔ 30；半小时 ↔ 30分钟；半天 ↔ 0.5天；一周 ↔ 7天。
 */
export function normalizeQuantities(text) {
    let value = normalizeWidth(text);
    value = value.replace(/半\s*个?\s*小时/g, '30分钟');
    value = value.replace(/半\s*个?\s*天/g, '0.5天');
    value = value.replace(/一\s*个?\s*星期/g, '7天');
    value = value.replace(/一\s*周/g, '7天');
    value = value.replace(/一\s*天/g, '1天');
    // 功率写法统一成「瓦」：40kW → 40000W，否则 40 会被当成厚度。
    value = value.replace(/(\d+(?:\.\d+)?)\s*[kK]\s*[wW]/g, (match, number) => {
        const n = Number(number);
        return Number.isFinite(n) ? String(Math.round(n * 1000)) + 'W' : match;
    });
    value = value.replace(/(\d+(?:\.\d+)?)\s*千瓦/g, (match, number) => {
        const n = Number(number);
        return Number.isFinite(n) ? String(Math.round(n * 1000)) + 'W' : match;
    });
    const unitPattern = QUANTITY_UNITS.sort((left, right) => right.length - left.length).join('|');
    value = value.replace(new RegExp(`([零〇一二两三四五六七八九十百千万]+)(?=\\s*(?:${unitPattern}))`, 'g'), (match) => {
        const number = chineseNumberToArabic(match);
        return Number.isFinite(number) ? String(number) : match;
    });
    value = value.replace(/([零〇一二两三四五六七八九十百千万]+)(?=$|[\s，。；、！？,.!?;:])/g, (match) => {
        const number = chineseNumberToArabic(match);
        return Number.isFinite(number) ? String(number) : match;
    });
    return value;
}

/** 去掉口语问句壳，保留问题里的事实词。 */
export function stripQuestionShells(text) {
    let value = normalizeWidth(text);
    for (const shell of QUESTION_SHELLS)
        value = value.split(shell).join(' ');
    return value.replace(/\s+/g, ' ').trim();
}

/** 所有汉字连续段。 */
function hanRuns(text) {
    return text.match(/[\u3400-\u4dbf\u4e00-\u9fff]+/g) ?? [];
}

/** 从归一化文本提取检索项：英文词、数字/单位、汉字二元词。 */
export function extractTerms(text) {
    const normalized = normalizeQuantities(stripQuestionShells(text)).toLowerCase();
    const terms = new Set();
    for (const word of normalized.match(/[a-z][a-z0-9_+#.-]*/g) ?? []) {
        // 连接符要留在词里（c++ / c# / v1.2 / x3e），但不能把词尾的连接符也算进去：
        // 「TubePro-回原点」这种标题会切出 "tubepro-"，跟正文里的 "tubepro" 对不上，
        // 整个语料的「产品-功能」式标题都会因此匹配不到标题词。
        const trimmed = word.replace(/[._-]+$/, '');
        if (trimmed)
            terms.add(trimmed);
    }
    for (const match of normalized.matchAll(/(\d+(?:\.\d+)?)\s*(次|天|周|月|年|小时|分钟|元|个|条|份|张|名|人|点|分|秒|岁|级|楼|号|页|遍|趟|台|件|项|家|位|只|本|辆|瓶|包|盒|箱|套|双|斤|克|公斤|米|公里|升|度|倍|成|折|期|届|班)?/g)) {
        terms.add(`n:${match[1]}`);
        if (match[2])
            terms.add(`u:${match[2]}`);
    }
    for (const run of hanRuns(normalized)) {
        for (let index = 0; index + 2 <= run.length; index += 1) {
            const bigram = run.slice(index, index + 2);
            // 停用字会吃掉召回，但「不透」「不出光」「不转」这类否定说法恰恰是故障提问的核心，
            // 含「不」的二元词要保留。
            if ([...bigram].some((char) => STOP_CHARS.has(char)) && !bigram.includes('不'))
                continue;
            terms.add(bigram);
        }
    }
    return [...terms];
}

/** 纯函数：按提问的主要字符区段判断语种。 */
export function detectLanguage(text) {
    const value = String(text ?? '');
    const counts = { 中文: 0, 日语: 0, 韩语: 0, 俄语: 0, 阿拉伯语: 0, 英语: 0, 泰语: 0, 越南语: 0 };
    for (const char of value) {
        const code = char.codePointAt(0) ?? 0;
        if (code >= 0x3040 && code <= 0x30ff)
            counts.日语 += 1;
        else if (code >= 0xac00 && code <= 0xd7af)
            counts.韩语 += 1;
        else if (code >= 0x4e00 && code <= 0x9fff)
            counts.中文 += 1;
        else if (code >= 0x0400 && code <= 0x04ff)
            counts.俄语 += 1;
        else if (code >= 0x0600 && code <= 0x06ff)
            counts.阿拉伯语 += 1;
        else if (code >= 0x0e00 && code <= 0x0e7f)
            counts.泰语 += 1;
        else if ((code >= 0x1ea0 && code <= 0x1ef9) || code === 0x0111 || code === 0x01a1 || code === 0x01b0 || code === 0x0103)
            counts.越南语 += 1;
        else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a))
            counts.英语 += 1;
    }
    if (counts.日语 > 0 && counts.日语 + counts.中文 > 0)
        return '日语';
    if (counts.泰语 > 0)
        return '泰语';
    if (counts.越南语 > 0)
        return '越南语';
    // 中文提问里带英文产品名（TubePro / CypNest / CypCut）很常见，
    // 按字符数硬比会把整句判成英语，进而要求模型用英语回答。
    // 只要汉字占比达到两成，就按中文处理。
    if (counts.中文 >= 2 && counts.中文 / Math.max(1, counts.中文 + counts.英语) >= 0.2)
        return '中文';
    let best = '未知';
    let bestCount = 0;
    for (const [name, count] of Object.entries(counts)) {
        if (count > bestCount) {
            best = name;
            bestCount = count;
        }
    }
    return best;
}

/**
 * 把资料正文切成条款/句子单元：先按换行和句末标点，过长时再按分号、逗号打包。
 * 不按固定字数从命中位置硬切。
 */
const ANSWER_LANGUAGE_WORDS = {
    中文: ['中文', '汉语', '简体', 'chinese', 'mandarin', 'китайск'],
    英语: ['英文', '英语', 'english', 'английск'],
    俄语: ['俄语', '俄文', 'russian', 'русск', 'по-русски'],
    日语: ['日语', '日文', 'japanese', '日本語', 'японск'],
    韩语: ['韩语', '韩文', 'korean', '한국어'],
    越南语: ['越南语', 'vietnamese', 'tiếng việt', 'tieng viet'],
    泰语: ['泰语', 'thai', 'ภาษาไทย'],
};
const LANGUAGE_REQUIREMENT_PATTERNS = [
    /(?:用|请用|以|使用)\s*([\u4e00-\u9fffA-Za-zÀ-ỹа-яё]{1,12})\s*(?:回答|回复|作答)/gu,
    /(?:answer|reply|respond)\s+(?:in|with)\s+([a-zà-ỹа-яё]+)/giu,
    /(?:отвечай|ответь|ответьте|отвечать)\s+на\s+([а-яё]+)/giu,
    /(?:trả lời|hãy trả lời)\s+bằng\s+([a-zà-ỹ]+)/giu,
    /(?:ตอบ)\s*(?:เป็น|ด้วย)\s*([\u0e00-\u0e7f]+)/gu,
];
function languageOfWord(word) {
    const text = String(word || '').toLowerCase();
    if (!text)
        return '';
    for (const [language, words] of Object.entries(ANSWER_LANGUAGE_WORDS)) {
        if (words.some((candidate) => text.includes(candidate.toLowerCase())))
            return language;
    }
    return '';
}
/**
 * 判回答语种：先看有没有「用中文回答 / answer in English」这类明确要求；
 * 没有要求时，按问题里各语种字符占比取最高的那个（中文与英文并列时优先中文）。
 * 返回的 question 已去掉「用 X 回答」这类要求句，检索只用问题本身。
 */
export function decideAnswerLanguage(text) {
    const value = String(text ?? '');
    let requirement = '';
    let question = value;
    for (const pattern of LANGUAGE_REQUIREMENT_PATTERNS) {
        pattern.lastIndex = 0;
        question = question.replace(pattern, (match, word) => {
            const language = languageOfWord(word);
            if (language && !requirement) {
                requirement = language;
                return ' ';
            }
            return match;
        });
    }
    const counts = { 中文: 0, 英语: 0, 俄语: 0, 日语: 0, 韩语: 0, 泰语: 0, 越南语: 0 };
    for (const char of question) {
        const code = char.codePointAt(0) ?? 0;
        if (code >= 0x3040 && code <= 0x30ff) {
            counts.日语 += 2;
            continue;
        }
        if (code >= 0xac00 && code <= 0xd7af) {
            counts.韩语 += 2;
            continue;
        }
        if (code >= 0x4e00 && code <= 0x9fff) {
            counts.中文 += 2;
            continue;
        }
        if (code >= 0x0400 && code <= 0x04ff) {
            counts.俄语 += 2;
            continue;
        }
        if (code >= 0x0e00 && code <= 0x0e7f) {
            counts.泰语 += 2;
            continue;
        }
        if ((code >= 0x1ea0 && code <= 0x1ef9) || code === 0x0111 || code === 0x01a1 || code === 0x01b0 || code === 0x0103) {
            counts.越南语 += 2;
            continue;
        }
        if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
            counts.英语 += 1;
        }
    }
    if (requirement)
        return { language: requirement, question: question.trim(), fromRequirement: true };
    if (counts.日语 > 0)
        return { language: '日语', question: question.trim(), fromRequirement: false };
    let best = '中文';
    let bestCount = 0;
    for (const [language, count] of Object.entries(counts)) {
        if (count > bestCount) {
            best = language;
            bestCount = count;
        }
    }
    if (counts.中文 > 0 && counts.中文 >= counts.英语 * 0.5)
        best = '中文';
    return { language: bestCount > 0 ? best : '未知', question: question.trim(), fromRequirement: false };
}

export function splitClauses(content, maxUnitChars = 600) {
    const normalized = String(content ?? '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .trim();
    const sentences = normalized
        .split(/\n+|(?<=[。！？!?])/u)
        .map((value) => value.trim())
        .filter(Boolean);
    const clauses = [];
    for (const sentence of sentences) {
        if (sentence.length <= maxUnitChars) {
            clauses.push(sentence);
            continue;
        }
        let buffer = '';
        for (const piece of sentence.split(/(?<=[；;，,])/u)) {
            if (buffer && buffer.length + piece.length > maxUnitChars) {
                clauses.push(buffer.trim());
                buffer = '';
            }
            buffer += piece;
        }
        if (buffer.trim())
            clauses.push(buffer.trim());
    }
    return clauses.length ? clauses : [normalized];
}

/** 条款里出现的数字集合，用于“数字/日期对不上就当不同条款”。 */
export function numbersIn(text) {
    return new Set([...String(text ?? '').matchAll(/\d+(?:\.\d+)?/g)].map((match) => match[0]));
}

/**
 * 提问里“单独写出来的”数字：型号里的数字不算。
 *
 * 「BCS100怎么实时标定」里的 100 是型号的一部分，不是尺寸。把它当尺寸的话，
 * 参数表那条取行逻辑会去正文里找最接近 100 的一行，取回来的是毫不相干的一句，
 * 而且它的权重是 2 倍，直接顶成第一条证据。
 */
export function standaloneNumbersIn(text) {
    const value = String(text ?? '');
    const found = new Set();
    for (const match of value.matchAll(/(\p{L})?(\d+(?:\.\d+)?)/gu)) {
        if (match[1] && /[a-z]/i.test(match[1]))
            continue;
        found.add(match[2]);
    }
    return found;
}

/**
 * 这一行是不是“没有答案价值的壳”：Markdown 标题、分类行、更新时间、附件清单、
 * 配图占位、被排除的视频链接、表格分隔线。
 *
 * 导出的资料每篇都以「# 标题 / - 分类：A / B / - 更新时间：…」开头，这些行里恰好
 * 含标题词，按词权重选窗时会被优先挑中，模型拿到的就是一行分类而不是答案。
 * 这类行不会被直接丢掉（有些资料正文只有下载链接，全丢就没有证据了），
 * 只在挑片段时降权，真正的正文句子一旦命中就排在它们前面。
 */
export function isNoiseClause(text) {
    const value = String(text ?? '').trim();
    if (!value)
        return true;
    return /^#{1,6}\s/.test(value)
        || /^[-*]\s*(分类|更新时间|标签|来源|作者|附件)\s*[：:]/.test(value)
        || /^#{0,6}\s*附件(（已下载）)?\s*$/.test(value)
        || /^>?\s*\[(视频已排除|图片已排除)\]/.test(value)
        || /^（配图\s*\d+\s*）$/.test(value)
        || /^[-*=_]{3,}$/.test(value)
        || /^\|?[\s\-:|]+\|?$/.test(value) && value.includes('-');
}

/** 整篇正文是不是只有壳（分类行、下载链接、附件清单）：这类资料的信息全在标题上。 */
export function isShellContent(content) {
    const lines = String(content ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!lines.length)
        return true;
    return lines.every((line) => isNoiseClause(line) || /^(【\d+】)?[^。！？]{0,40}(下载链接|链接)[：:]/.test(line));
}

/**
 * 只有壳的资料里，实际的内容载体是什么：视频、配图还是下载链接。
 *
 * 这套语料里有三百来篇正文只剩一行「> [视频已排除] …」或几个「（配图 01）」。
 * 片段只能给出标题，模型拿到标题却看不出没有正文，容易自己编一套步骤。
 * 明确写出「只有视频教程」，模型就会告诉对方去看视频，而不是编造。
 */
export function shellCarrier(content) {
    const value = String(content ?? '');
    if (/\[(视频已排除|视频)\]/.test(value) || /\.(mp4|mov|avi|mkv)/i.test(value))
        return '视频教程';
    if (/（配图\s*\d+\s*）/.test(value) || /\[图片已排除\]/.test(value))
        return '配图';
    if (/(下载链接|链接)[：:]/.test(value) || /附件/.test(value))
        return '附件下载链接';
    return '';
}

/**
 * 把长资料按 Markdown 标题切成章节，返回 [{ heading, text }]。
 *
 * 整本手册（TubesT-User-Manual 8.3 万字、TubePro-V4-Multi-Chuck 15.8 万字）作为一条记录入库时，
 * 挑片段是在整篇上做的：命中词散落在十几个章节里，窗口往往落在第一个撞词的地方，
 * 真正讲这件事的那一节拿不到。先定位章节、再在章节内挑片段，整本手册才答得上具体问题。
 */
export function sectionsOf(content, minChars = 4000) {
    const normalized = String(content ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (normalized.length < minChars)
        return [];
    const lines = normalized.split('\n');
    const sections = [];
    let heading = '';
    let buffer = [];
    const flush = () => {
        const text = buffer.join('\n').trim();
        if (text)
            sections.push({ heading, text });
        buffer = [];
    };
    for (const line of lines) {
        const headingMatch = /^(#{1,6})\s*(.+?)\s*$/.exec(line);
        const sheetMatch = /^##\s*工作表[：:]\s*(.+?)\s*$/.exec(line);
        if (headingMatch || sheetMatch) {
            flush();
            heading = (sheetMatch ? sheetMatch[1] : headingMatch[2]).trim();
            continue;
        }
        buffer.push(line);
    }
    flush();
    if (sections.length < 2)
        return [];
    // 章节过长（整本手册里一节就上万字）时按固定上限再切，保证片段选择在可控范围内做。
    const limited = [];
    for (const section of sections) {
        if (section.text.length <= 6000) {
            limited.push(section);
            continue;
        }
        const pieces = splitClauses(section.text, 600);
        let buffer2 = '';
        for (const piece of pieces) {
            if (buffer2 && buffer2.length + piece.length > 4000) {
                limited.push({ heading: section.heading, text: buffer2.trim() });
                buffer2 = '';
            }
            buffer2 += `${piece}\n`;
        }
        if (buffer2.trim())
            limited.push({ heading: section.heading, text: buffer2.trim() });
    }
    return limited;
}

/**
 * 长资料：先选中最相关的章节，再在该章节内挑片段。章节标题会拼在片段前面，
 * 让模型知道这段话出自手册的哪一节。
 */
export function chooseSectionSnippet(content, queryTerms, maxChars, weightOf = () => 1) {
    const sections = sectionsOf(content);
    if (!sections.length)
        return '';
    const terms = [...new Set(queryTerms)];
    let best = null;
    for (const section of sections) {
        const haystack = normalizeQuantities(`${section.heading}\n${section.text}`).toLowerCase();
        const sectionNumbers = numbersIn(haystack);
        let score = 0;
        const headingText = normalizeQuantities(section.heading).toLowerCase();
        for (const term of terms) {
            const bare = term.replace(/^[nu]:/, '');
            const hit = term.startsWith('n:') ? sectionNumbers.has(bare) : haystack.includes(bare);
            if (!hit)
                continue;
            // 命中在章节标题上，说明这一节就是在讲这件事。
            score += weightOf(term) * (headingText.includes(bare) ? 2.2 : 1);
        }
        if (!best || score > best.score)
            best = { section, score };
    }
    if (!best || best.score <= 0)
        return '';
    const limit = Math.max(40, Math.trunc(maxChars) || 320);
    const heading = best.section.heading ? `${best.section.heading}：` : '';
    const inner = chooseSnippet(best.section.text, terms, Math.max(40, limit - heading.length), weightOf);
    if (!inner)
        return '';
    return trimSnippet(`${heading}${inner}`);
}

/**
 * 这一段是不是“只有个标题/设问，没有答案”：加粗小标题（**跟随振动抑制**）、
 * 以冒号或问号收尾的引子（**路径检查是什么？**）。
 *
 * 资料里这类行恰好含提问词，很容易被选成唯一片段，模型就只收到一个小标题。
 * 这种片段要往后续正文补几句，而不是直接丢掉 —— 它本身是定位答案的线索。
 */
function isLabelOnly(text) {
    const value = String(text ?? '').replace(/\*+/g, '').trim();
    if (!value || value.length > 24)
        return false;
    return /[：:？?]$/.test(value) || !/[。！；]/.test(value);
}

/** 片段只剩一个小标题时，按条款顺序往后补正文，补到上限为止。 */
function padAfterLabel(items, info, limit) {
    const text = items.map((item) => item.clause).join(' ');
    if (!items.length || !isLabelOnly(text))
        return items;
    const padded = [...items];
    let length = text.length;
    let next = items[items.length - 1].index + 1;
    while (next < info.length && length < limit) {
        const candidate = info[next];
        if (!candidate.noise) {
            const addLength = candidate.clause.length + 1;
            if (length + addLength > limit)
                break;
            padded.push(candidate);
            length += addLength;
            if (!isLabelOnly(candidate.clause))
                break;
        }
        next += 1;
    }
    return padded;
}

/** 从内容里挑与检索词最相关、且落在 maxChars 内的一段。 */
/** 参数表题：按提问里的尺寸找最接近的那一行，连同表头一起给出。 */
function normalizePower(text) {
    return String(text ?? '')
        .replace(/(\d+(?:\.\d+)?)\s*[kK]\s*[wW]/g, (match, number) => String(Math.round(Number(number) * 1000)) + 'W')
        .replace(/(\d+(?:\.\d+)?)\s*千瓦/g, (match, number) => String(Math.round(Number(number) * 1000)) + 'W');
}

export function chooseNumberRowSnippet(content, queryNumbers, maxChars = 500, queryTerms = []) {
    const all = [...new Set(queryNumbers ?? [])].map((value) => Number(value)).filter((value) => Number.isFinite(value));
    const wanted = all.filter((value) => value >= 1 && value <= 200);
    const bigNumbers = all.filter((value) => value >= 1000);
    if (!wanted.length)
        return '';
    // 一句里常同时出现「1 台」「15mm」：厚度用最大的那个小数字，避免被数量词带偏。
    const target = Math.max(...wanted);
    const lines = String(content ?? '').split(/\r?\n/);
    // 先按「功率/型号」这种大数定位工作表，再在表内找最接近的厚度行，
    // 否则会挑到别的功率表里同样接近的行。
    let from = 0;
    let to = lines.length;
    if (bigNumbers.length) {
        // 同一功率下可能有「平面 / 坡口」多张表：按提问里的其他词（平面、坡口、氧气…）选表。
        const words = (queryTerms || []).filter((term) => !term.startsWith('n:') && !term.startsWith('u:'));
        let heading = -1;
        let bestScore = -1;
        for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index];
            const trimmed = line.trim();
            if (!/^#{1,6}\s|^工作表/.test(trimmed) && !/W\s*\(/.test(line))
                continue;
            const values = [...numbersIn(normalizePower(line))].map(Number);
            if (!bigNumbers.some((value) => values.includes(value)))
                continue;
            const score = words.filter((word) => line.includes(word)).length;
            if (score > bestScore) {
                heading = index;
                bestScore = score;
            }
        }
        if (heading >= 0) {
            from = heading;
            for (let index = heading + 1; index < lines.length; index += 1) {
                const text = lines[index].trim();
                if (/^#{1,6}\s/.test(text) || /^工作表/.test(text)) {
                    to = index;
                    break;
                }
            }
        }
        else {
            // 问的功率在文档里找不到对应工作表：不拿别的功率表凑数。
            return '';
        }
    }
    let best = null;
    for (let index = from; index < to; index += 1) {
        const line = lines[index].trim();
        if (!line)
            continue;
        const values = [...numbersIn(normalizePower(line))].map(Number).filter((value) => Number.isFinite(value));
        if (values.length < 3)
            continue;
        const head = values[0];
        const distance = Math.abs(head - target);
        if (!best || distance < best.distance)
            best = { distance, index, want: target };
    }
    if (!best)
        return '';
    if (best.distance > Math.max(2, best.want * 0.6))
        return '';
    // 把表头（工作表名、型号、列名）和目标行一起给模型，否则只看到一串数字分不清列。
    let headerAt = -1;
    for (let index = best.index; index >= Math.max(from, best.index - 12); index -= 1) {
        if (/材料|厚度|Thickness/i.test(lines[index])) {
            headerAt = index;
            break;
        }
    }
    const headerLines = headerAt >= 0 ? lines.slice(Math.max(from, headerAt - 3), headerAt + 1) : [];
    const rowLines = lines.slice(Math.max(from, best.index - 2), Math.min(to - 1, best.index + 2));
    const text = [...headerLines, ...rowLines].join('\n');
    return text.slice(0, Math.max(200, Math.trunc(maxChars) || 500));
}
export function chooseSnippet(content, queryTerms, maxChars, weightOf = () => 1) {
    const limit = Math.max(40, Math.trunc(maxChars) || 320);
    const terms = [...new Set(queryTerms)];
    const clauses = splitClauses(content, Math.max(limit, 240));
    const info = clauses.map((clause, index) => {
        const searchable = normalizeQuantities(clause).toLowerCase();
        const clauseNumbers = numbersIn(searchable);
        const matched = [];
        let score = 0;
        for (const term of terms) {
            let hit = false;
            let partial = false;
            if (term.startsWith('n:')) {
                hit = clauseNumbers.has(term.slice(2));
                if (!hit) {
                    // 「15mm 的碳钢用哪行」：表里往往只有 14、16，允许取最接近的厚度行。
                    const want = Number(term.slice(2));
                    if (Number.isFinite(want) && want > 0) {
                        const tolerance = Math.max(1, Math.round(want * 0.1));
                        for (const raw of clauseNumbers) {
                            const value = Number(raw);
                            if (Number.isFinite(value) && Math.abs(value - want) <= tolerance) {
                                hit = true;
                                partial = true;
                                break;
                            }
                        }
                    }
                }
            }
            else if (term.startsWith('u:'))
                hit = searchable.includes(term.slice(2));
            else
                hit = searchable.includes(term);
            if (hit) {
                matched.push(term);
                score += weightOf(term) * (partial ? 0.55 : 1);
            }
        }
        return { clause, index, score, matched, noise: isNoiseClause(clause) };
    });
    // 壳行（标题、分类、更新时间、配图占位）里含标题词，按词权重算分往往不低，
    // 但它不回答任何问题。统一打到实句之后：有实句命中就不会再选到壳行。
    for (const item of info) {
        if (item.noise && item.score > 0)
            item.score *= 0.08;
    }
    const bestSingle = info.reduce((left, right) => (right.score > left.score ? right : left), info[0] ?? { clause: '', index: 0, score: 0, matched: [], noise: true });
    if (!info.length)
        return '';
    // 表格题常常“列名在一行、M10 这一行在下面几行”；只取单条会拿到表头。
    // 在 maxChars 内找覆盖查询词最多的一段连续条款，同样覆盖时取更短的一段。
    if (bestSingle.clause.length <= limit) {
        let bestWindow = { start: bestSingle.index, end: bestSingle.index, weight: bestSingle.score, length: bestSingle.clause.length };
        for (let start = 0; start < info.length; start += 1) {
            // 窗口不要从壳行起头：否则「# 标题 + - 分类：…」这两行就能把窗口占满。
            if (info[start].noise && info[start].score <= 0)
                continue;
            let weight = 0;
            let length = 0;
            const covered = new Set();
            for (let end = start; end < info.length; end += 1) {
                const addLength = (end > start ? 1 : 0) + info[end].clause.length;
                if (length + addLength > limit)
                    break;
                length += addLength;
                for (const term of info[end].matched) {
                    if (!covered.has(term)) {
                        covered.add(term);
                        // 壳行贡献的覆盖也要打折，不然加一行分类行就能“多覆盖两个词”。
                        weight += weightOf(term) * (info[end].noise ? 0.08 : 1);
                    }
                }
                if (weight > bestWindow.weight || (weight === bestWindow.weight && length < bestWindow.length))
                    bestWindow = { start, end, weight, length };
            }
        }
        // 同一节下用 1、2、3、 编号的相邻条款：只要相邻条款也命中了查询词，
        // 且总长不超过上限，就一起给模型。避免“迟到会有处罚吗”只拿到罚款那一条，
        // 漏掉“超过三十分钟未办临时请假按旷工半天”的另一条。
        const 编号 = (text) => /(?:^|\s)(?:\d+|[一二三四五六七八九十]+)[、.．]/.test(String(text).slice(0, 40));
        if (!terms.some((term) => term.startsWith('n:')) && 编号(info[bestWindow.end].clause)) {
            let start = bestWindow.start;
            let end = bestWindow.end;
            let length = info.slice(start, end + 1).reduce((sum, item, index) => sum + item.clause.length + (index ? 1 : 0), 0);
            let next = end + 1;
            while (next < info.length && 编号(info[next].clause) && info[next].matched.length
                && length + 1 + info[next].clause.length <= limit) {
                end = next;
                length += 1 + info[next].clause.length;
                next += 1;
            }
            let previous = start - 1;
            while (previous >= 0 && 编号(info[previous].clause) && info[previous].matched.length
                && length + 1 + info[previous].clause.length <= limit) {
                start = previous;
                length += 1 + info[previous].clause.length;
                previous -= 1;
            }
            return trimSnippet(padAfterLabel(dropEdgeNoise(info.slice(start, end + 1)), info, limit).map((item) => item.clause).join(' '));
        }
        return trimSnippet(padAfterLabel(dropEdgeNoise(info.slice(bestWindow.start, bestWindow.end + 1)), info, limit).map((item) => item.clause).join(' '));
    }
    // 条款本身仍超长：围绕最佳子句，按分号/逗号边界向外扩到上限。
    const best = bestSingle;
    const pieces = best.clause.split(/(?<=[；;，,])/u).map((value) => value.trim()).filter(Boolean);
    let pivot = pieces.findIndex((piece) => terms.some((term) => normalizeQuantities(piece).toLowerCase().includes(term.replace(/^[nu]:/, ''))));
    if (pivot < 0)
        pivot = 0;
    let start = pivot;
    let end = pivot + 1;
    let length = pieces[pivot].length;
    while (start > 0 && length + pieces[start - 1].length + 1 <= limit) {
        start -= 1;
        length += pieces[start].length + 1;
    }
    while (end < pieces.length && length + pieces[end].length + 1 <= limit) {
        length += pieces[end].length + 1;
        end += 1;
    }
    return trimSnippet(pieces.slice(start, end).join(' ').slice(0, limit));
}

function trimSnippet(value) {
    return String(value).replace(/\s+/g, ' ').trim();
}

/**
 * 掐掉片段首尾的壳行：窗口内部的壳行留着（去掉会把上下文割断），
 * 但以「# 标题」或「- 分类：…」开头/结尾的片段读起来像没答到问题。
 * 全是壳行时原样返回，至少还能给出标题。
 */
function dropEdgeNoise(items) {
    let start = 0;
    let end = items.length - 1;
    while (start <= end && items[start].noise)
        start += 1;
    while (end >= start && items[end].noise)
        end -= 1;
    if (start > end)
        return items;
    return items.slice(start, end + 1);
}

/** 这句是不是“标准如下 / 见下表”这种引导句（真正内容在后面的表里）。 */
export function isTableLeadIn(snippet) {
    const text = String(snippet ?? '');
    return text.length <= 160 && /(如下|见下表|标准见下表)/.test(text);
}

/**
 * 从资料里找“职级 / 飞机 / 动车 / 火车 / 轮船 / 用车”这类表，按查询词挑最相关的一段。
 * 用于“引导句 + 表格”被切成两份时，把表补充成第二条 evidence。
 */
export function chooseTableSnippet(content, queryTerms, maxChars) {
    const normalized = String(content ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = normalized.split('\n');
    const labels = ['飞机', '动车', '火车', '轮船', '用车'];
    let start = -1;
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (labels.filter((label) => line.includes(label)).length >= 4) {
            start = index;
            break;
        }
    }
    if (start < 0)
        return '';
    const block = lines.slice(start, Math.min(lines.length, start + 16)).join(' ');
    return chooseSnippet(block, queryTerms, maxChars);
}

/** 判断回答里是否照抄了资料中连续 minRun 个字符（忽略空白）。 */
export function hasVerbatimCopy(answer, sources, minRun = 30) {
    const run = Math.max(10, Math.trunc(minRun) || 30);
    const normalizedAnswer = String(answer ?? '').replace(/\s+/g, '');
    if (normalizedAnswer.length < run)
        return false;
    const normalizedSources = (Array.isArray(sources) ? sources : [sources])
        .map((value) => String(value ?? '').replace(/\s+/g, ''))
        .filter(Boolean);
    for (const source of normalizedSources) {
        if (source.length < run)
            continue;
        for (let index = 0; index + run <= normalizedAnswer.length; index += 1) {
            if (source.includes(normalizedAnswer.slice(index, index + run)))
                return true;
        }
    }
    return false;
}

/**
 * 命中阈值：score 是「这条资料覆盖了提问里多少信息量」，取值 0~1，与知识库篇数无关。
 *
 * 旧版本的 score 是 BM25 分值的绝对值（阈值 1.4），而 BM25 里的 IDF 和长度归一都跟
 * 「库里有多少篇、平均多长」绑在一起：同一句「迟到三次会怎么样」在 2 篇库里算出 1.392
 * 被判没查到，往库里再放一篇无关资料就变成 1.719 命中。阈值改挂在覆盖率上之后，
 * 加资料、删资料不会再翻转已经问得通的问题。
 *
 * 0.6 这个值由 docs/project-knowledge-review-README.md 的样本集标定：正样本里覆盖率
 * 最低的是「迟到三十分钟以内怎么处罚」(0.667)，而「今天迟到了天气怎么样」这种只沾一个词的
 * 提问是 0.500 —— 阈值落在两者之间。覆盖率不到线、但实词命中够多的长提问由
 * COVERAGE_STRONG_CHARS 兜底，不靠调这个数。
 */
export const KNOWLEDGE_HIT_THRESHOLD = 0.6;

/** 供微信桥接等调用方复用同一条命中线，避免各自写死 0.5 这类旧阈值。 */
export function isKnowledgeHit(evidence) {
    // searchLocalKnowledge 返回的证据带 coverage / matchedChars / titleCoverage：按原始判定复算，
    // 否则「覆盖率不到线、但实词命中够多」的那一类会在这里被二次过滤掉。
    if (evidence && Number.isFinite(Number(evidence.coverage)))
        return isCoverageHit(evidence.coverage, evidence.matchedChars, evidence.titleCoverage, evidence.topical);
    return Number(evidence?.score ?? 0) >= KNOWLEDGE_HIT_THRESHOLD;
}

/**
 * 过于泛化的词不能单独构成命中：单靠“办法 / 规定 / 流程”撞到标题不算证据。
 * 发票、迟到、罚款这类领域词仍然可以单独命中。
 */
export const GENERIC_TERMS = new Set([
    '办法', '规定', '制度', '流程', '管理', '公司', '员工', '情况', '问题', '内容',
    '资料', '文件', '工作', '时间', '处理', '执行', '要求', '相关', '具体', '以上',
    '需要', '多久', '要多', '上班', '下班', '每天', '今天', '明天', '昨天', '时候',
    '现在', '可以', '可能', '一定', '一般', '进行', '使用', '通过', '方式', '方面',
    '部分', '一些', '事情', '东西', '多少', '怎样', '如何',
]);

/** 单字凑分保护：至少有一个长度 ≥ 2 的有效检索项命中，且不能只有泛化词。 */
export function hasStrongTermMatch(matchedTerms) {
    const terms = matchedTerms ?? [];
    const informative = terms.filter((term) => !term.startsWith('n:') && !term.startsWith('u:') && !GENERIC_TERMS.has(term));
    if (!informative.length)
        return false;
    return informative.some((term) => [...term].length >= 2);
}

/** 提问里「有信息量」的检索项：丢掉数字、单位和泛化词，剩下的才决定问的是哪件事。 */
export function informativeTerms(queryTerms) {
    return (queryTerms ?? []).filter((term) => !term.startsWith('n:') && !term.startsWith('u:') && !GENERIC_TERMS.has(term));
}

/** 一组检索项覆盖到的不同汉字/字母，用字符而不是词计数，避免二元词重叠被重复计算。 */
function termChars(terms) {
    const chars = new Set();
    for (const term of terms ?? []) {
        for (const char of String(term))
            chars.add(char);
    }
    return chars;
}

/**
 * 这条资料覆盖了提问里多少信息量：命中项覆盖的字符数 ÷ 全部信息项覆盖的字符数。
 *
 * 用字符覆盖率而不是 BM25 绝对分做命中线，是因为覆盖率只跟「提问和这篇资料」有关，
 * 跟库里有几篇、平均多长无关 —— 否则往库里加一篇无关资料就能让旧问题从「没查到」变成命中。
 * 同时它天然挡住「问打标机、靠『重量』这一个词擦出别的资料」：擦边命中的覆盖率很低。
 */
export function coverageRatio(informative, matchedTerms) {
    const all = termChars(informative);
    if (!all.size)
        return 0;
    const matched = termChars(informativeTerms(matchedTerms));
    let hit = 0;
    for (const char of matched) {
        if (all.has(char))
            hit += 1;
    }
    return hit / all.size;
}

/**
 * 提问很长时覆盖率会被无关闲聊字稀释：「差旅费多久能报下来」切出来的二元词里，
 * 「旅费 / 费多 / 报下 / 下来」都是跨词边界的碎片，资料侧不会有，分母却照算。
 * 所以覆盖率不达线时再看一条：命中的实词字符够不够多。
 *
 * 取 4 = 两个双字领域词。只沾一个词的提问（「今天迟到了天气怎么样」只命中「迟到」，
 * 2 个字）仍然算没查到，这是旧版本会答错的那一类。
 */
export const COVERAGE_STRONG_CHARS = 4;

/**
 * 提问实词很少时（「老板」「天气」这种两个字就问完了）光看覆盖率会 100% 命中：
 * 库里任何一篇正文里出现过「老板」都算全覆盖。这类单薄提问额外要求标题也对得上，
 * 「贴边怎么弄」能命中标题为《CypNest-贴边》的那篇，「你们老板是谁」则命不中任何标题。
 */
export const THIN_QUERY_TITLE_COVERAGE = 0.5;

/**
 * 密度判据的分母：平均每 200 字出现一次，才算这篇资料真的在讲这个词。
 *
 * 《考勤管理办法》136 字里「迟到」出现两次（一次/68 字），整篇就是在讲迟到；
 * 《TubesT-脚本Excel导入》902 字里「老板」也出现两次（一次/451 字），只是举例时提到。
 * 200 落在这两者之间。
 */
export const TOPICAL_DENSITY_CHARS = 200;

/** 这些检索项在正文里最多出现了几次（取出现最多的那个实词）。 */
export function termProminence(content, terms) {
    const haystack = normalizeQuantities(String(content ?? '')).toLowerCase();
    if (!haystack)
        return 0;
    let best = 0;
    for (const term of informativeTerms(terms ?? [])) {
        const bare = String(term).toLowerCase();
        if (bare.length < 2)
            continue;
        let count = 0;
        let from = 0;
        for (;;) {
            const at = haystack.indexOf(bare, from);
            if (at < 0)
                break;
            count += 1;
            from = at + 1;
        }
        if (count > best)
            best = count;
    }
    return best;
}

/**
 * 这篇资料是不是真的在讲这个词，而不是顺口提了一句。
 *
 * 「你们老板是谁」在《TubesT-脚本Excel导入》里撞上一句「A老板接固定客户的加工订单」，
 * 902 字里就这一次，密度远低于一次/600 字；而《考勤管理办法》全文 22 字就讲迟到，
 * 同样只出现一次，密度却很高。按密度而不是绝对次数区分这两种情形。
 */
export function isTopicalMatch(content, terms) {
    const count = termProminence(content, terms);
    if (!count)
        return false;
    const length = String(content ?? '').length;
    return count * TOPICAL_DENSITY_CHARS >= length;
}

/**
 * 命中判定：覆盖率达线，或实词命中字符足够多（长提问被闲聊稀释时的兜底）。
 *
 * titleCoverage / topical 省略时按旧行为放行：外部调用方（host.js 的 是命中 兜底分支）
 * 可能拿不到这两个字段，不能因为缺字段就把本来命中的证据全部判掉。
 */
export function isCoverageHit(coverage, matchedChars, titleCoverage, topical) {
    const chars = Number(matchedChars);
    const thin = Number.isFinite(chars) && chars < COVERAGE_STRONG_CHARS;
    const titleKnown = Number.isFinite(Number(titleCoverage));
    // 提问里只有一个短实词（「老板」「天气」）时，覆盖率必然是 100%，挡不住任何东西。
    // 这类单薄提问要么标题对得上，要么这篇资料真的在讲这个词，否则算没查到。
    if (thin && titleKnown && Number(titleCoverage) < THIN_QUERY_TITLE_COVERAGE && topical !== true)
        return false;
    if (Number(coverage) >= KNOWLEDGE_HIT_THRESHOLD)
        return true;
    // 标题本身就在讲提问的那件事，就算覆盖率被碎片稀释也算命中。
    // 「寻边不准怎么回事」切出「寻边 / 边不 / 不准」，《HypCut-电容寻边》只对上「寻边」
    // （覆盖率 0.5），但标题正中；反倒是正文里同时出现「寻边」和「不准」的排查类资料
    // 能凑满覆盖率。这一条让标题对得上的资料不被挡在门外。
    if (titleKnown && Number(titleCoverage) >= THIN_QUERY_TITLE_COVERAGE)
        return true;
    if (chars < COVERAGE_STRONG_CHARS || !(Number(coverage) > 0))
        return false;
    // 覆盖率不达线时的兜底只给「确实在讲这件事」的资料。
    // 「报销流程是什么」经同义词扩展出「报费用」，靠正文里一句「其它费用中输入金额」
    // 凑到 4 个实词字符 —— 标题不沾、全文只出现一次，这种不该算查到。
    if (titleKnown && Number(titleCoverage) <= 0 && topical === false)
        return false;
    return true;
}

/** 命中项里有多少不同实词字符，配合 isCoverageHit 使用。 */
export function matchedCharCount(matchedTerms) {
    return termChars(informativeTerms(matchedTerms)).size;
}
