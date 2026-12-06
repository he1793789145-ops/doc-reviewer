'use strict';
/**
 * 文档审查工具 — 主入口
 *
 * 用法：
 *   node cli.js <文档路径> [--rules <规则集名>] [--out <输出目录>]
 *   node cli.js --list-rules
 *
 * 零第三方依赖，只需 Node 22+（用到 node:zlib）。
 */

const fs = require('node:fs');
const path = require('node:path');

const { extractDocument } = require('./lib/doc.js');
const { review } = require('./lib/review.js');
const { toMarkdown, toHtml } = require('./lib/report.js');

const ROOT = __dirname;
const RULES_DIR = path.join(ROOT, 'rules');

/* ---------------- 参数解析 ---------------- */

function parseArgs(argv) {
  const args = { file: null, rules: null, out: null, listRules: false, textOnly: false };
  const rest = argv.slice(2);

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--list-rules' || a === '-l') args.listRules = true;
    else if (a === '--rules' || a === '-r') args.rules = rest[++i];
    else if (a === '--out' || a === '-o') args.out = rest[++i];
    else if (a === '--text' || a === '-t') args.textOnly = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (!a.startsWith('-')) args.file = a;
  }
  return args;
}

/* ---------------- 规则集加载 ---------------- */

function listRuleSets() {
  if (!fs.existsSync(RULES_DIR)) return [];
  return fs
    .readdirSync(RULES_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const full = path.join(RULES_DIR, f);
      try {
        const j = JSON.parse(fs.readFileSync(full, 'utf8'));
        return {
          file: full,
          key: path.basename(f, '.json'),
          name: j.name || path.basename(f, '.json'),
          version: j.version || '1.0',
          count: (j.rules || []).filter((r) => r.enabled !== false).length,
          description: j.description || '',
        };
      } catch (e) {
        return { file: full, key: path.basename(f, '.json'), name: '(解析失败)', error: e.message };
      }
    });
}

function loadRuleSet(name) {
  const sets = listRuleSets();
  if (!sets.length) {
    throw new Error(`规则集目录为空：${RULES_DIR}`);
  }

  if (!name) {
    // 默认用第一个
    const first = sets[0];
    return JSON.parse(fs.readFileSync(first.file, 'utf8'));
  }

  const hit = sets.find(
    (s) => s.key === name || s.name === name || s.key.includes(name) || s.name.includes(name)
  );
  if (!hit) {
    throw new Error(
      `找不到规则集「${name}」。可用：\n` + sets.map((s) => `  - ${s.key}（${s.name}）`).join('\n')
    );
  }
  return JSON.parse(fs.readFileSync(hit.file, 'utf8'));
}

/* ---------------- 主流程 ---------------- */

function main() {
  const args = parseArgs(process.argv);

  if (args.help) {
    printHelp();
    return;
  }

  if (args.listRules) {
    const sets = listRuleSets();
    console.log('\n可用规则集：\n');
    for (const s of sets) {
      console.log(`  ${s.key}`);
      console.log(`    名称：${s.name} v${s.version}｜启用规则 ${s.count} 条`);
      if (s.description) console.log(`    说明：${s.description}`);
      console.log('');
    }
    return;
  }

  if (!args.file) {
    printHelp();
    process.exitCode = 1;
    return;
  }

  const filePath = path.resolve(args.file);
  if (!fs.existsSync(filePath)) {
    console.error(`文件不存在：${filePath}`);
    process.exitCode = 1;
    return;
  }

  /* 1. 提取文本 */
  const buf = fs.readFileSync(filePath);
  const filename = path.basename(filePath);
  let doc;
  try {
    doc = extractDocument(buf, filename);
  } catch (e) {
    console.error(`解析失败：${e.message}`);
    process.exitCode = 1;
    return;
  }

  console.log(`\n已解析：${filename}`);
  console.log(`  格式：${doc.format.toUpperCase()}`);
  if (doc.meta.pageCount) console.log(`  页数：${doc.meta.pageCount}`);
  console.log(`  字符：${doc.text.length}`);

  if (!doc.text.trim()) {
    console.error('\n警告：未提取到任何文本。可能是扫描件（图片型 PDF），需 OCR 后再审查。');
    process.exitCode = 2;
    return;
  }

  if (args.textOnly) {
    console.log('\n----- 提取文本 -----\n');
    console.log(doc.text);
    return;
  }

  /* 2. 审查 */
  const ruleSet = loadRuleSet(args.rules);
  const result = review(doc.text, doc.pages, ruleSet);

  /* 3. 生成报告 */
  const outDir = path.resolve(args.out || path.join(ROOT, 'output'));
  fs.mkdirSync(outDir, { recursive: true });

  const stem = path.basename(filename, path.extname(filename));
  const stamp = tsCompact(new Date());
  const base = `${stem}-审查报告-${stamp}`;

  const mdPath = path.join(outDir, `${base}.md`);
  const htmlPath = path.join(outDir, `${base}.html`);
  const txtPath = path.join(outDir, `${base}-原文提取.txt`);

  const meta = {
    filename,
    format: doc.format,
    pageCount: doc.meta.pageCount || null,
    textLength: doc.text.length,
  };

  fs.writeFileSync(mdPath, toMarkdown(result, meta), 'utf8');
  fs.writeFileSync(htmlPath, toHtml(result, meta), 'utf8');
  fs.writeFileSync(txtPath, doc.text, 'utf8');

  /* 4. 控制台摘要 */
  printSummary(result, { mdPath, htmlPath, txtPath });
}

function printSummary(r, paths) {
  const line = '─'.repeat(58);
  console.log(`\n${line}`);
  console.log(`规则集：${r.ruleSetName} v${r.ruleSetVersion}`);
  console.log(`检查项：${r.total} 条`);
  console.log(line);

  const order = ['pass', 'warn', 'fail', 'manual', 'missing'];
  const label = { pass: '符合', warn: '需关注', fail: '不符合', manual: '需人工复核', missing: '未找到' };
  for (const k of order) {
    if (r.counts[k]) console.log(`  ${label[k].padEnd(6, '　')} ${r.counts[k]}`);
  }

  console.log(line);
  console.log(`总体结论：${r.overall}`);

  // 列出不通过的项
  const bad = r.results.filter((x) => x.level === 'fail' || x.level === 'missing');
  if (bad.length) {
    console.log(`\n需处理（${bad.length} 项）：`);
    for (const b of bad) {
      const tag = b.level === 'fail' ? '✗' : '?';
      console.log(`  ${tag} [${b.category}] ${b.title}${b.location ? ` @${b.location}` : ''}`);
      if (b.note) console.log(`      ${b.note}`);
    }
  }

  console.log(`\n报告已生成：`);
  console.log(`  HTML（可打印 PDF）：${paths.htmlPath}`);
  console.log(`  Markdown：          ${paths.mdPath}`);
  console.log(`  原文提取：          ${paths.txtPath}`);
  console.log('');
}

function printHelp() {
  console.log(`
文档审查工具 — 解析文档、按规则审查、生成报告

用法：
  node cli.js <文档路径> [选项]

选项：
  -r, --rules <名称>   指定规则集（默认第一个）
  -o, --out <目录>     输出目录（默认 ./output）
  -t, --text           只提取文本，不做审查
  -l, --list-rules     列出可用规则集
  -h, --help           显示帮助

支持格式：PDF、DOCX、TXT、MD
（不支持加密 PDF、旧版 .doc、扫描件需先 OCR）

示例：
  node cli.js 计算书.pdf
  node cli.js 计算书.pdf --rules 结构计算书
  node cli.js 报告.docx --rules 实验报告 --out ./结果
  node cli.js 报告.pdf --text
`);
}

function tsCompact(d) {
  return (
    `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}` +
    `-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`
  );
}

main();
