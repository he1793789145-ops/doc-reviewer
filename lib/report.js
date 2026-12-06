'use strict';
/**
 * 报告生成器：Markdown + HTML
 * HTML 版可直接打印成 PDF，样式与审查结论的语义色一致
 */

const { LEVEL_LABEL } = require('./review.js');

/* ---------------- Markdown ---------------- */

function toMarkdown(result, meta) {
  const L = [];
  const d = new Date(result.reviewedAt);
  const ts = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;

  L.push(`# 文档审查报告`);
  L.push('');
  L.push(`| 项 | 内容 |`);
  L.push(`|---|---|`);
  L.push(`| 审查文件 | ${meta.filename} |`);
  L.push(`| 文件格式 | ${String(meta.format).toUpperCase()} |`);
  L.push(`| 页数 / 字数 | ${meta.pageCount ? meta.pageCount + ' 页' : '—'} / ${meta.textLength} 字 |`);
  L.push(`| 规则集 | ${result.ruleSetName} v${result.ruleSetVersion} |`);
  L.push(`| 审查时间 | ${ts} |`);
  L.push(`| **总体结论** | **${result.overall}** |`);
  L.push('');
  L.push(`## 统计`);
  L.push('');
  L.push(`| 结论 | 数量 |`);
  L.push(`|---|---|`);
  for (const k of ['pass', 'warn', 'fail', 'manual', 'missing']) {
    if (result.counts[k]) L.push(`| ${LEVEL_LABEL[k]} | ${result.counts[k]} |`);
  }
  L.push(`| 合计 | ${result.total} |`);
  L.push('');

  for (const [cat, items] of Object.entries(result.byCategory)) {
    L.push(`## ${cat}`);
    L.push('');
    L.push(`| 检查项 | 结论 | 说明 | 位置 |`);
    L.push(`|---|---|---|---|`);
    for (const r of items) {
      const note = (r.note || '').replace(/\|/g, '\\|');
      L.push(`| ${r.title} | ${LEVEL_LABEL[r.level]} | ${note} | ${r.location || '—'} |`);
    }
    L.push('');

    // 有证据的单独列出
    const withEv = items.filter((r) => r.evidence);
    if (withEv.length) {
      L.push(`<details><summary>原文证据（${withEv.length} 条）</summary>`);
      L.push('');
      for (const r of withEv) {
        L.push(`- **${r.title}**${r.standard ? `（标准：${r.standard}）` : ''}`);
        L.push(`  > ${r.evidence}`);
      }
      L.push('');
      L.push(`</details>`);
      L.push('');
    }
  }

  L.push(`---`);
  L.push('');
  L.push(`> 本报告由规则自动生成，结论可复现：相同文档 + 相同规则集 = 相同结论。`);
  L.push(`> 「未找到」表示规则要求的内容在文本中未检索到，不等于文档错误，需人工确认是否为扫描件或图片。`);
  L.push(`> 「需人工复核」表示规则无法自动判定，需审查人判断。`);

  return L.join('\n');
}

/* ---------------- HTML ---------------- */

function toHtml(result, meta) {
  const d = new Date(result.reviewedAt);
  const ts = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;

  const overallClass = {
    '通过': 'ok',
    '通过（含人工复核项）': 'ok',
    '有条件通过': 'warn',
    '需补充材料': 'warn',
    '不通过': 'bad',
  }[result.overall] || 'warn';

  const catHtml = Object.entries(result.byCategory).map(([cat, items]) => {
    const rows = items.map((r) => {
      const ev = r.evidence
        ? `<div class="ev">${esc(r.evidence)}</div>`
        : '';
      return `<tr class="lv-${r.level}">
        <td class="t">${esc(r.title)}${r.weight === 'critical' ? '<span class="crit">必查</span>' : ''}
          ${r.standard ? `<div class="std">${esc(r.standard)}</div>` : ''}
          ${ev}
        </td>
        <td class="lv"><span class="tag ${r.level}">${LEVEL_LABEL[r.level]}</span></td>
        <td class="note">${esc(r.note || '')}</td>
        <td class="loc">${esc(r.location || '—')}</td>
      </tr>`;
    }).join('');

    return `<section>
      <h2>${esc(cat)}</h2>
      <table>
        <thead><tr><th>检查项 / 标准 / 原文证据</th><th>结论</th><th>说明</th><th>位置</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </section>`;
  }).join('');

  const stat = ['pass', 'warn', 'fail', 'manual', 'missing']
    .filter((k) => result.counts[k])
    .map((k) => `<div class="stat ${k}"><b>${result.counts[k]}</b><span>${LEVEL_LABEL[k]}</span></div>`)
    .join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>文档审查报告 - ${esc(meta.filename)}</title>
<style>
  @page { size: A4; margin: 14mm 14mm; }
  * { margin:0; padding:0; box-sizing:border-box; }
  body {
    font-family:"Microsoft YaHei","PingFang SC","Hiragino Sans GB",sans-serif;
    font-size:10pt; line-height:1.55; color:#1a1a1a; background:#f7f5f1;
    padding:20px;
  }
  .wrap { max-width:900px; margin:0 auto; background:#fff; padding:28px 32px; border-radius:6px; }
  header { border-bottom:2px solid #1c3d5a; padding-bottom:12px; margin-bottom:18px; }
  h1 { font-size:19pt; font-weight:700; letter-spacing:.5px; }
  .sub { font-size:9pt; color:#666; margin-top:5px; }
  .verdict { display:flex; align-items:center; gap:14px; margin:16px 0 20px; }
  .verdict .big {
    font-size:15pt; font-weight:700; padding:8px 18px; border-radius:5px;
  }
  .ok { background:#e6f1e9; color:#1f6b42; }
  .warn { background:#f8eeda; color:#8a6416; }
  .bad { background:#fbe8dc; color:#9c3327; }
  .meta { font-size:9pt; color:#555; }
  .meta b { color:#222; }
  .stats { display:flex; gap:10px; flex-wrap:nowrap; margin-bottom:22px; }
  .stat {
    flex:0 1 auto; min-width:96px; text-align:center; padding:9px 14px; border-radius:5px;
    border:1px solid #e5e1da; background:#fcfbf9;
  }
  .stat b { display:block; font-size:15pt; font-variant-numeric:tabular-nums; }
  .stat span { font-size:8.5pt; color:#666; }
  .stat.pass b { color:#1f6b42; }
  .stat.fail b { color:#9c3327; }
  .stat.warn b { color:#8a6416; }
  .stat.missing b { color:#8a6d1f; }
  .stat.manual b { color:#3a5f8a; }
  section { margin-bottom:24px; page-break-inside:auto; }
  h2 {
    font-size:12pt; font-weight:700; color:#1c3d5a;
    border-bottom:1px solid #c8d5e2; padding-bottom:4px; margin-bottom:8px;
  }
  table { width:100%; border-collapse:collapse; font-size:9pt; }
  th {
    text-align:left; font-weight:600; color:#555; font-size:8.5pt;
    padding:5px 8px; border-bottom:1.5px solid #ddd; background:#faf9f7;
  }
  td { padding:7px 8px; border-bottom:1px solid #eee; vertical-align:top; }
  tr { page-break-inside:avoid; }
  td.t { width:44%; }
  td.lv { width:12%; white-space:nowrap; }
  td.note { width:30%; color:#444; }
  td.loc { width:14%; color:#777; font-size:8.5pt; white-space:nowrap; }
  .std { font-size:8.2pt; color:#888; margin-top:2px; }
  .ev {
    font-size:8.2pt; color:#555; background:#f6f5f2; border-left:2px solid #ccc;
    padding:4px 7px; margin-top:4px; border-radius:2px; line-height:1.45;
    font-family:Consolas,"Courier New",monospace; word-break:break-all;
  }
  .crit {
    display:inline-block; font-size:7.5pt; color:#9c3327; background:#fbe8dc;
    padding:0 5px; border-radius:3px; margin-left:5px; vertical-align:1px;
  }
  .tag {
    display:inline-block; font-size:8.2pt; font-weight:600;
    padding:1px 8px; border-radius:10px; white-space:nowrap;
  }
  .tag.pass { background:#e6f1e9; color:#1f6b42; }
  .tag.fail { background:#fbe8dc; color:#9c3327; }
  .tag.warn { background:#f8eeda; color:#8a6416; }
  .tag.missing { background:#f7f0d9; color:#8a6d1f; }
  .tag.manual { background:#eaf0f6; color:#3a5f8a; }
  footer {
    margin-top:26px; padding-top:12px; border-top:1px dashed #ddd;
    font-size:8.5pt; color:#888; line-height:1.6;
  }
  .toolbar { position:fixed; right:20px; bottom:20px; }
  .toolbar button {
    padding:9px 18px; border:none; border-radius:5px; background:#1c3d5a;
    color:#fff; font-size:9.5pt; font-family:inherit; cursor:pointer;
  }
  @media print {
    body { background:#fff; padding:0; }
    .wrap { max-width:none; padding:0; box-shadow:none; border-radius:0; }
    .toolbar { display:none !important; }
  }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>文档审查报告</h1>
    <div class="sub">${esc(meta.filename)}</div>
  </header>

  <div class="verdict">
    <div class="big ${overallClass}">${esc(result.overall)}</div>
    <div class="meta">
      <b>${esc(result.ruleSetName)}</b> v${esc(result.ruleSetVersion)}<br>
      ${meta.format ? String(meta.format).toUpperCase() : ''} · ${meta.pageCount ? meta.pageCount + ' 页 · ' : ''}${meta.textLength} 字 · ${esc(ts)}
    </div>
  </div>

  <div class="stats">${stat}</div>

  ${catHtml}

  <footer>
    本报告由规则自动生成，结论可复现：相同文档 + 相同规则集 = 相同结论。<br>
    「未找到」表示规则要求的内容在文本中未检索到，不等于文档错误，需人工确认是否为扫描件或图片。<br>
    「需人工复核」表示规则无法自动判定，需审查人判断。
  </footer>
</div>

<div class="toolbar"><button onclick="window.print()">打印 / 导出 PDF</button></div>
</body>
</html>`;
}

/* ---------------- 工具 ---------------- */

function p2(n) { return String(n).padStart(2, '0'); }

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

module.exports = { toMarkdown, toHtml };
