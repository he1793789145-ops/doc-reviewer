'use strict';
/**
 * 工具层：Agent 可以调用的原子能力
 *
 * 设计原则：
 * - 每个工具是一个纯函数，输入输出都是 JSON 可序列化的
 * - 工具自己声明 schema，Agent 靠 schema 决定怎么调
 * - 工具不做决策，只做事。决策留给 Agent。
 *
 * 为什么这样切：Agent 的价值在于「决定调哪个工具、按什么顺序调」，
 * 不在于「会不会解析 PDF」。把解析封装成工具，Agent 才能组合出流程。
 */

const fs = require('node:fs');
const path = require('node:path');

const { extractDocument } = require('../lib/doc.js');
const { review } = require('../lib/review.js');

/* ============ 工具注册表 ============ */

const registry = new Map();

function registerTool(def) {
  registry.set(def.name, def);
}

function listTools() {
  return [...registry.values()].map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
}

function getTool(name) {
  return registry.get(name);
}

/**
 * 执行工具。永远返回 { ok, result | error }，不抛异常——
 * Agent 需要看到错误并自己决定怎么处理，而不是整个流程崩掉。
 */
async function runTool(name, args) {
  const tool = registry.get(name);
  if (!tool) return { ok: false, error: `未知工具：${name}` };

  // 最小参数校验
  for (const [key, spec] of Object.entries(tool.parameters || {})) {
    if (spec.required && (args[key] === undefined || args[key] === null)) {
      return { ok: false, error: `缺少必填参数：${key}` };
    }
  }

  try {
    const result = await tool.handler(args || {});
    return { ok: true, result };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/* ============ 工具 1：解析文档 ============ */

registerTool({
  name: 'parse_document',
  description:
    '解析单个 PDF/DOCX/TXT 文件，返回纯文本、页数和格式。后续所有工具都依赖它的结果。',
  parameters: {
    path: { type: 'string', required: true, description: '文件绝对路径' },
  },
  handler: async ({ path: p }) => {
    if (!fs.existsSync(p)) throw new Error(`文件不存在：${p}`);
    const buf = fs.readFileSync(p);
    const doc = extractDocument(buf, path.basename(p));
    if (!doc.text.trim()) {
      throw new Error('未提取到文本，可能是扫描件（需 OCR）');
    }
    return {
      path: p,
      filename: path.basename(p),
      format: doc.format,
      pageCount: doc.meta.pageCount || null,
      charCount: doc.text.length,
      text: doc.text,
    };
  },
});

/* ============ 工具 2：文档分类 ============ */

// 分类规则：关键词命中计分，取最高分。这是确定性的，不依赖 LLM。
//
// 中英双语：真实企业文档经常中英混排，或整份是英文（技术报告、外方提供的试验报告）。
// 只写中文关键词会把英文文档全部判成「其他」——这是实测踩到的。
const DOC_TYPES = {
  结构计算书: {
    keywords: [
      // 中文
      'PKPM', 'SATWE', 'YJK', '盈建科', '层间位移角', '抗震等级', '恒载', '活载',
      '荷载', '配筋', '混凝土强度', '结构计算',
      // 英文
      'load combination', 'seismic', 'storey drift', 'story drift', 'reinforcement',
      'structural calculation', 'modal analysis', 'shear wall',
    ],
    weight: 1,
  },
  检测报告: {
    keywords: [
      // 中文
      '检测', '试验', '回弹', '样本', '检测报告', '判定依据', '委托单位', '抽样',
      // 英文
      'test report', 'testing', 'specimen', 'sample', 'results', 'method',
      'procedure', 'objective', 'aggregate', 'concrete', 'compressive', 'cube',
      'sieve', 'moisture content', 'laboratory',
    ],
    weight: 1,
  },
  合同协议: {
    keywords: [
      '甲方', '乙方', '合同', '协议', '签订', '违约', '价款', '履行期限',
      'agreement', 'contract', 'party a', 'party b', 'liability', 'termination',
    ],
    weight: 1,
  },
  专利证书: {
    keywords: [
      '专利', '实用新型', '发明人', '专利号', '授权', '证书', '权利要求',
      'patent', 'inventor', 'claims', 'utility model',
    ],
    weight: 1,
  },
  技术方案: {
    keywords: [
      '方案', '设计说明', '技术路线', '实施', '工艺', '系统架构',
      'technical proposal', 'design', 'architecture', 'implementation',
      'specification', 'workflow',
    ],
    weight: 1,
  },
};

registerTool({
  name: 'classify_document',
  description:
    '根据文本内容判断文档类型（结构计算书 / 检测报告 / 合同协议 / 专利证书 / 技术方案 / 其他）。返回类型与判定依据。',
  parameters: {
    text: { type: 'string', required: true, description: '文档全文' },
  },
  handler: async ({ text }) => {
    // 大小写不敏感匹配：真实文档里 PKPM / pkpm / Pkpm 都出现过
    const lower = text.toLowerCase();

    const scores = [];
    for (const [type, cfg] of Object.entries(DOC_TYPES)) {
      const hits = cfg.keywords.filter((k) => lower.includes(k.toLowerCase()));
      if (hits.length) {
        scores.push({ type, score: hits.length * cfg.weight, matched: hits });
      }
    }
    scores.sort((a, b) => b.score - a.score);

    if (!scores.length) {
      return { type: '其他', confidence: 'low', matched: [], alternatives: [] };
    }

    const top = scores[0];
    const second = scores[1];

    // 置信度：看命中词种类数，而不是原始出现次数
    // （同一个词出现 60 次不代表分类更可信，命中 6 个不同词才说明确实是那类文档）
    let confidence = 'low';
    if (top.matched.length >= 5 && (!second || top.score >= second.score * 1.5)) confidence = 'high';
    else if (top.matched.length >= 3) confidence = 'medium';

    return {
      type: top.type,
      confidence,
      matched: top.matched,
      score: top.score,
      alternatives: scores.slice(1, 3).map((s) => ({ type: s.type, score: s.score, matched: s.matched })),
    };
  },
});

/* ============ 工具 3：字段提取 ============ */

// 字段定义：正则 + 取值后处理。
//
// 关键：真实 PDF 提取出来的文本会在字之间插入空格
//（"项目 名称 :" / "设防烈度 7 （ 0.15g ）"），
// 所以所有正则都必须容忍 \s* 出现在任何两个字符之间，否则一条都匹配不到。
const S = '\\s*'; // 允零或多个空白的简写

const FIELD_PATTERNS = {
  项目名称: [new RegExp(`项目${S}名${S}称${S}[:：]?${S}([^\\s，。\\n]{2,40})`, 'i'), new RegExp(`工程${S}名${S}称${S}[:：]?${S}([^\\s，。\\n]{2,40})`, 'i')],
  项目编号: [new RegExp(`项目${S}编${S}号${S}[:：]?${S}([A-Za-z0-9\\-\\.]{3,30})`, 'i'), new RegExp(`工程${S}编${S}号${S}[:：]?${S}([A-Za-z0-9\\-\\.]{3,30})`, 'i')],
  计算人: [new RegExp(`计${S}算${S}人${S}[:：]?${S}([^\\s，。\\n]{2,20})`, 'i'), new RegExp(`编${S}制${S}人${S}[:：]?${S}([^\\s，。\\n]{2,20})`, 'i')],
  校核人: [new RegExp(`校${S}核${S}人${S}[:：]?${S}([^\\s，。\\n]{2,20})`, 'i'), new RegExp(`审${S}核${S}人${S}[:：]?${S}([^\\s，。\\n]{2,20})`, 'i')],
  日期: [new RegExp(`日${S}期${S}[:：]?${S}(\\d{4}${S}[-年\\.]${S}\\d{1,2}${S}[-月\\.]${S}${S}\\d{1,2})`, 'i')],
  抗震设防烈度: [
    new RegExp(`(?:地震${S})?(?:抗震${S})?设${S}防${S}烈${S}度${S}[:：]?${S}(\\d+${S}(?:度|（${S}[\\d.]+g${S}）|\\(${S}[\\d.]+g${S}\\)))`, 'i'),
    new RegExp(`设${S}防${S}烈${S}度${S}[:：]?${S}(\\d+${S}（${S}[\\d.]+g${S}）)`, 'i'),
  ],
  抗震等级: [new RegExp(`抗${S}震${S}等${S}级[^\\n]{0,30}?([一二三四]${S}级)`, 'i')],
  混凝土强度等级: [
    new RegExp(`(?:混凝土${S}标${S}号|混凝土${S}强${S}度${S}等${S}级)${S}[:：]?${S}(C${S}\\d{2})`, 'i'),
    /\b(C(?:15|20|25|30|35|40|45|50|55|60))\b/,
  ],
  钢筋级别: [new RegExp(`钢${S}筋${S}级${S}别${S}[:：]?${S}(HRB${S}?\\d{3}|HPB${S}?\\d{3})`, 'i'), /\b(HRB\s?\d{3})\b/],
  基本风压: [new RegExp(`基${S}本${S}风${S}压[^0-9]{0,15}([\\d.]+)`), /基本风压[^0-9]{0,10}([\d.]+)/],
};

/** 去掉匹配结果里的多余空白，让输出可读 */
function cleanValue(v) {
  return String(v)
    .replace(/\s+/g, ' ')
    .replace(/\s*([（()）:\-\.])\s*/g, '$1')
    .trim();
}

registerTool({
  name: 'extract_fields',
  description:
    '从文本中提取结构化字段（项目名称、计算人、校核人、日期、抗震等级、混凝土强度等）。不传 fieldNames 则提取全部已知字段。',
  parameters: {
    text: { type: 'string', required: true, description: '文档全文' },
    fieldNames: { type: 'array', description: '指定要提取的字段名，不传则全部' },
  },
  handler: async ({ text, fieldNames }) => {
    const names = fieldNames && fieldNames.length ? fieldNames : Object.keys(FIELD_PATTERNS);
    const found = {};
    const missing = [];

    for (const name of names) {
      const patterns = FIELD_PATTERNS[name];
      if (!patterns) { missing.push(name); continue; }

      let value = null;
      for (const re of patterns) {
        const m = re.exec(text);
        if (m) { value = cleanValue(m[1]); break; }
      }
      if (value) found[name] = value;
      else missing.push(name);
    }

    return {
      found,
      missing,
      coverage: `${Object.keys(found).length}/${names.length}`,
    };
  },
});

/* ====="==== 工具 4：规则审查 ==== */

function loadRuleSet(name) {
  const dir = path.join(__dirname, '..', 'rules');
  if (!fs.existsSync(dir)) throw new Error(`规则集目录不存在：${dir}`);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  if (!files.length) throw new Error('没有可用的规则集');

  const pick = name
    ? files.find((f) => f.includes(name) || f.replace('.json', '') === name)
    : files[0];
  if (!pick) {
    throw new Error(`找不到规则集「${name}」。可用：${files.map((f) => f.replace('.json', '')).join(', ')}`);
  }
  return JSON.parse(fs.readFileSync(path.join(dir, pick), 'utf8'));
}

registerTool({
  name: 'review_with_rules',
  description:
    '按规则集审查文本，逐项判定符合/不符合/未找到/需人工复核，并给出总体结论。',
  parameters: {
    text: { type: 'string', required: true, description: '文档全文' },
    ruleSet: { type: 'string', required: false, description: '规则集名称（如「结构计算书」），不传用默认' },
    pages: { type: 'array', required: false, description: '分页文本，用于定位页码' },
  },
  handler: async ({ text, ruleSet, pages }) => {
    const rules = loadRuleSet(ruleSet);
    const r = review(text, pages || null, rules);
    return {
      ruleSet: r.ruleSetName,
      overall: r.overall,
      counts: r.counts,
      total: r.total,
      failures: r.results
        .filter((x) => x.level === 'fail' || x.level === 'missing')
        .map((x) => ({
          title: x.title,
          category: x.category,
          level: x.level,
          note: x.note,
          location: x.location,
        })),
    };
  },
});

/* ============ 工具 5：写文件 ============ */

registerTool({
  name: 'write_file',
  description: '把内容写入指定路径的文件（用于保存中间结果或最终报告）。',
  parameters: {
    path: { type: 'string', required: true, description: '目标文件路径' },
    content: { type: 'string', required: true, description: '要写入的内容' },
  },
  handler: async ({ path: p, content }) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
    return { path: p, bytes: Buffer.byteLength(content, 'utf8') };
  },
});

module.exports = { listTools, getTool, runTool, registry };
