'use strict';
/**
 * 规则审查引擎
 *
 * 设计取向（与物料测试系统一致）：
 * - 规则是数据，不是代码。审查项写在 rules.json 里，改规则不用改程序。
 * - 每条规则 = 检查项 + 标准 + 提取方式 + 判定逻辑 + 依据
 * - 结论可复现：同样的文本 + 同样的规则 = 同样的结论
 * - 不猜：找不到就报「未找到」，不填默认值；无法判定就报「需人工复核」
 *
 * 三种检查类型：
 *   presence  —— 必须出现某关键词（或任一别名）
 *   absence   —— 不得出现某关键词
 *   pattern   —— 必须匹配某正则（如编号格式、日期格式）
 *   numeric   —— 提取数值并与阈值比较
 */

/* ---------------- 结论等级 ---------------- */

const LEVEL = {
  PASS: 'pass',
  WARN: 'warn',
  FAIL: 'fail',
  MANUAL: 'manual',
  MISSING: 'missing',
};

const LEVEL_LABEL = {
  pass: '符合',
  warn: '需关注',
  fail: '不符合',
  manual: '需人工复核',
  missing: '未找到',
};

/* ---------------- 单条规则执行 ---------------- */

/**
 * @param {object} rule 规则定义
 * @param {string} text 待审查全文
 * @param {string[]} [pages] PDF 分页文本（用于定位）
 * @returns {object} 审查结果
 */
function runRule(rule, text, pages) {
  const base = {
    id: rule.id,
    title: rule.title,
    category: rule.category || '通用',
    weight: rule.weight || 'normal', // critical | normal | minor
    standard: rule.standard || '',
    basis: rule.basis || '',
    location: null,
    evidence: null,
    note: '',
  };

  const found = [];

  switch (rule.type) {
    /* --- 必须出现 --- */
    case 'presence': {
      const aliases = toArray(rule.keywords);
      // 精确关键词
      for (const kw of aliases) {
        const hit = locate(text, kw, pages);
        if (hit) found.push({ kw, ...hit });
      }
      // 正则别名（应对同义写法，如「设防烈度」/「抗震设防烈度」）
      for (const px of toArray(rule.regexes)) {
        const re = new RegExp(px, 'i');
        const m = re.exec(text);
        if (m) {
          const where = pageOf(text, m.index, pages);
          found.push({ kw: m[0], where, context: text.slice(Math.max(0, m.index - 45), m.index + m[0].length + 45) });
        }
      }

      if (found.length) {
        return {
          ...base,
          level: LEVEL.PASS,
          location: found[0].where,
          evidence: clip(found[0].context, found[0].kw),
          note: found.length > 1 ? `命中「${found[0].kw}」（共 ${found.length} 处写法）` : '',
        };
      }
      return {
        ...base,
        level: LEVEL.MISSING,
        note: `未找到：${[...aliases, ...toArray(rule.regexes)].join(' / ')}`,
      };
    }

    /* --- 不得出现 --- */
    case 'absence': {
      const bad = toArray(rule.keywords);
      for (const kw of bad) {
        const hit = locate(text, kw, pages);
        if (hit) found.push({ kw, ...hit });
      }
      if (!found.length) {
        return { ...base, level: LEVEL.PASS, note: `未出现禁用内容（${bad.join(' / ')}）` };
      }
      return {
        ...base,
        level: LEVEL.FAIL,
        location: found[0].where,
        evidence: clip(found[0].context, found[0].kw),
        note: `出现禁用内容「${found[0].kw}」`,
      };
    }

    /* --- 正则匹配 --- */
    case 'pattern': {
      const re = new RegExp(rule.pattern, rule.flags || '');
      const m = re.exec(text);
      if (!m) {
        return {
          ...base,
          level: rule.optional ? LEVEL.MANUAL : LEVEL.MISSING,
          note: `未匹配到预期格式：${rule.patternDesc || rule.pattern}`,
        };
      }
      const where = pageOf(text, m.index, pages);
      return {
        ...base,
        level: LEVEL.PASS,
        location: where,
        evidence: clip(text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40), m[0]),
        note: `匹配「${m[0]}」`,
      };
    }

    /* --- 数值比较 --- */
    case 'numeric': {
      // rule.pattern 里第一个捕获组必须是数字
      const re = new RegExp(rule.pattern, rule.flags || '');
      const m = re.exec(text);
      if (!m) {
        return {
          ...base,
          level: LEVEL.MISSING,
          note: `未能提取数值：${rule.patternDesc || rule.pattern}`,
        };
      }
      const value = parseFloat(m[1]);
      const verdict = compare(value, rule.operator, rule.threshold);
      const where = pageOf(text, m.index, pages);

      return {
        ...base,
        level: verdict.ok ? LEVEL.PASS : LEVEL.FAIL,
        location: where,
        evidence: clip(text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40), m[0]),
        note: `${rule.fieldName || '数值'} = ${value}，标准 ${opLabel(rule.operator)} ${rule.threshold}${rule.unit || ''}${verdict.ok ? '' : '（不满足）'}`,
        value,
      };
    }

    /* --- 多条件组合（全部满足才算通过） --- */
    case 'all': {
      const sub = (rule.checks || []).map((c) => runRule({ ...c, category: rule.category }, text, pages));
      const failed = sub.filter((s) => s.level !== LEVEL.PASS);
      const level = failed.length === 0
        ? LEVEL.PASS
        : failed.some((f) => f.level === LEVEL.FAIL) ? LEVEL.FAIL
        : failed.some((f) => f.level === LEVEL.MISSING) ? LEVEL.MISSING
        : LEVEL.MANUAL;

      return {
        ...base,
        level,
        location: (sub.find((s) => s.location) || {}).location || null,
        evidence: (sub.find((s) => s.evidence) || {}).evidence || null,
        note: failed.length
          ? `未满足 ${failed.length}/${sub.length} 项：${failed.map((f) => f.title).join('、')}`
          : `全部 ${sub.length} 项均满足`,
        children: sub,
      };
    }

    default:
      return { ...base, level: LEVEL.MANUAL, note: `未知规则类型：${rule.type}` };
  }
}

/* ---------------- 辅助 ---------------- */

function toArray(v) {
  if (Array.isArray(v)) return v.filter(Boolean);
  if (typeof v === 'string' && v) return [v];
  return [];
}

function kw0(found) {
  return found[0].kw;
}

function locate(text, kw, pages) {
  const idx = text.indexOf(kw);
  if (idx < 0) return null;
  const from = Math.max(0, idx - 45);
  const to = Math.min(text.length, idx + kw.length + 45);
  return {
    where: pageOf(text, idx, pages),
    context: text.slice(from, to),
  };
}

/** 根据全文字符偏移推算页码（需要 pages 数组） */
function pageOf(text, index, pages) {
  if (!Array.isArray(pages) || !pages.length) return null;
  let acc = 0;
  for (let i = 0; i < pages.length; i++) {
    // 页面之间用 \n\n 连接
    acc += pages[i].length + 2;
    if (index < acc) return `第 ${i + 1} 页`;
  }
  return `第 ${pages.length} 页`;
}

function clip(s, needle) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (!needle) return t.length > 120 ? t.slice(0, 120) + '…' : t;
  // 以命中词为中心截取
  const i = t.indexOf(needle);
  if (i < 0) return t.length > 120 ? t.slice(0, 120) + '…' : t;
  const start = Math.max(0, i - 45);
  const end = Math.min(t.length, i + needle.length + 45);
  return (start > 0 ? '…' : '') + t.slice(start, end) + (end < t.length ? '…' : '');
}

function compare(value, op, threshold) {
  const t = Number(threshold);
  switch (op) {
    case '>=': return { ok: value >= t };
    case '>': return { ok: value > t };
    case '<=': return { ok: value <= t };
    case '<': return { ok: value < t };
    case '==': return { ok: value === t };
    case '!=': return { ok: value !== t };
    default: return { ok: false };
  }
}

function opLabel(op) {
  return { '>=': '≥', '>': '>', '<=': '≤', '<': '<', '==': '=', '!=': '≠' }[op] || op;
}

/* ---------------- 整份文档审查 ---------------- */

/**
 * @param {string} text 全文
 * @param {string[]|null} pages 分页
 * @param {object} ruleSet 规则集 { name, version, rules: [] }
 */
function review(text, pages, ruleSet) {
  const rules = (ruleSet.rules || []).filter((r) => r.enabled !== false);
  const results = rules.map((r) => runRule(r, text, pages));

  const counts = { pass: 0, warn: 0, fail: 0, manual: 0, missing: 0 };
  for (const r of results) counts[r.level] = (counts[r.level] || 0) + 1;

  // 总体结论：有 critical 失败即不通过
  const criticalFail = results.filter((r) => r.level === LEVEL.FAIL && r.weight === 'critical');
  const anyFail = results.filter((r) => r.level === LEVEL.FAIL);
  const anyMissing = results.filter((r) => r.level === LEVEL.MISSING && r.weight === 'critical');

  let overall;
  if (criticalFail.length) overall = '不通过';
  else if (anyMissing.length) overall = '需补充材料';
  else if (anyFail.length) overall = '有条件通过';
  else if (results.some((r) => r.level === LEVEL.MANUAL)) overall = '通过（含人工复核项）';
  else overall = '通过';

  // 按类别分组
  const byCategory = {};
  for (const r of results) {
    (byCategory[r.category] = byCategory[r.category] || []).push(r);
  }

  return {
    ruleSetName: ruleSet.name || '未命名规则集',
    ruleSetVersion: ruleSet.version || '1.0',
    reviewedAt: new Date().toISOString(),
    overall,
    counts,
    total: results.length,
    results,
    byCategory,
    textLength: text.length,
    pageCount: Array.isArray(pages) ? pages.length : null,
  };
}

module.exports = { review, runRule, LEVEL, LEVEL_LABEL };
