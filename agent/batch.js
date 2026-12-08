'use strict';
/**
 * 批量处理：把一个目录里的文档逐个跑 Agent，汇总成一份报告
 *
 * 这一层是 FDE 场景里最实用的部分——真实交付不是「处理一份」，
 * 而是「有一批文件，先分拣、再按类型处理、最后出一份汇总」。
 */

const fs = require('node:fs');
const path = require('node:path');
const { runAgent } = require('./runner.js');

const SUPPORTED = new Set(['.pdf', '.docx', '.txt', '.md']);

function scanDir(dir) {
  const out = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const abs = path.join(d, e.name);
      if (e.isDirectory()) walk(abs);
      else if (SUPPORTED.has(path.extname(e.name).toLowerCase())) out.push(abs);
    }
  })(dir);
  return out.sort();
}

/**
 * @param {string} dir 目录
 * @param {object} opts { verbose, concurrency }
 */
async function runBatch(dir, opts = {}) {
  const files = scanDir(dir);
  if (!files.length) throw new Error(`目录里没有支持的文档：${dir}`);

  const verbose = opts.verbose !== false;
  if (verbose) console.log(`\n扫描到 ${files.length} 个文档\n`);

  const results = [];
  let idx = 0;

  for (const f of files) {
    idx++;
    if (verbose) console.log(`[${idx}/${files.length}] ${path.basename(f)}`);

    try {
      const r = await runAgent(f, { verbose });
      results.push({
        file: path.basename(f),
        path: f,
        ok: true,
        type: r.classification ? r.classification.type : '(未分类)',
        confidence: r.classification ? r.classification.confidence : null,
        pageCount: r.parsed ? r.parsed.pageCount : null,
        charCount: r.parsed ? r.parsed.charCount : null,
        fields: r.fields ? r.fields.found : {},
        missingFields: r.fields ? r.fields.missing : [],
        review: r.review
          ? {
              overall: r.review.overall,
              total: r.review.total,
              // failures 是数组，保留完整内容——上层报告要逐项列出
              failures: r.review.failures || [],
              failureCount: (r.review.failures || []).length,
            }
          : null,
        stepCount: r.stats.stepCount,
        durationMs: r.stats.durationMs,
        mode: r.mode,
        trajectory: r.trajectory,
      });
    } catch (e) {
      if (verbose) console.log(`  ✗ 处理失败：${e.message}`);
      results.push({ file: path.basename(f), path: f, ok: false, error: e.message });
    }

    if (verbose) console.log('');
  }

  return {
    dir,
    generatedAt: new Date().toISOString(),
    fileCount: files.length,
    results,
  };
}

/* ============ 汇总报告 ============ */

function toMarkdown(batch) {
  const L = [];
  L.push(`# 批量文档处理报告`);
  L.push('');
  L.push(`| 项 | 值 |`);
  L.push(`|---|---|`);
  L.push(`| 扫描目录 | \`${batch.dir}\` |`);
  L.push(`| 文档数 | ${batch.fileCount} |`);
  L.push(`| 生成时间 | ${new Date(batch.generatedAt).toLocaleString('zh-CN')} |`);
  L.push('');

  const ok = batch.results.filter((r) => r.ok);
  const failed = batch.results.filter((r) => !r.ok);

  L.push(`## 总览`);
  L.push('');
  const byType = {};
  for (const r of ok) byType[r.type] = (byType[r.type] || 0) + 1;
  for (const [t, n] of Object.entries(byType)) L.push(`- ${t}：${n} 份`);
  if (failed.length) L.push(`- 处理失败：${failed.length} 份`);
  L.push('');

  L.push(`## 明细`);
  L.push('');
  L.push(`| 文件 | 类型 | 置信度 | 页数 | 字段覆盖 | 审查结论 | 步数 | 耗时 |`);
  L.push(`|---|---|---|---|---|---|---|---|`);
  for (const r of ok) {
    const cov = r.fields ? `${Object.keys(r.fields).length}/${Object.keys(r.fields).length + r.missingFields.length}` : '—';
    L.push(
      `| ${r.file} | ${r.type} | ${r.confidence || '—'} | ${r.pageCount || '—'} | ${cov} | ${r.review ? r.review.overall : '未审查'} | ${r.stepCount} | ${r.durationMs}ms |`
    );
  }
  L.push('');

  // 需要处理的
  const needAction = ok.filter((r) => r.review && r.review.failureCount > 0);
  if (needAction.length) {
    L.push(`## 需要处理的文档（${needAction.length} 份）`);
    L.push('');
    for (const r of needAction) {
      L.push(`### ${r.file} — ${r.review.overall}`);
      L.push('');
      L.push(`| 检查项 | 结论 | 说明 | 位置 |`);
      L.push(`|---|---|---|---|`);
      for (const f of r.review.failures) {
        L.push(`| ${f.title} | ${f.level === 'fail' ? '不符合' : '未找到'} | ${(f.note || '').replace(/\|/g, '\\|')} | ${f.location || '—'} |`);
      }
      L.push('');
    }
  }

  if (failed.length) {
    L.push(`## 处理失败`);
    L.push('');
    for (const r of failed) L.push(`- ${r.file}：${r.error}`);
    L.push('');
  }

  L.push(`---`);
  L.push('');
  L.push(`> 本报告由文档 Agent 自动生成。每份文档的处理轨迹（调了哪些工具、传了什么、返回什么）记录在 JSON 里，可复核。`);

  return L.join('\n');
}

module.exports = { runBatch, toMarkdown, scanDir };
