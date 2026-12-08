'use strict';
/**
 * 文档处理 Agent — 命令行入口
 *
 * 用法：
 *   node agent.js <文件或目录> [选项]
 *   node agent.js --tools          列出可用工具
 *
 * 选项：
 *   --out <目录>     输出目录（默认 ./output/agent）
 *   --batch          强制按批处理模式（目录自动批处理）
 *   --quiet          只输出结果，不显示每一步
 *   --json           额外输出机器可读的 JSON
 *
 * 环境变量（可选，不配也能跑）：
 *   AGENT_API_KEY    LLM API key（DeepSeek / OpenAI 兼容）
 *   AGENT_BASE_URL   接口地址（默认 https://api.deepseek.com/v1）
 *   AGENT_MODEL      模型名（默认 deepseek-chat）
 *   AGENT_OFFLINE=1  强制使用离线确定性模式
 */

const fs = require('node:fs');
const path = require('node:path');

const { listTools } = require('./agent/tools.js');
const { runAgent } = require('./agent/runner.js');
const { runBatch, toMarkdown } = require('./agent/batch.js');
const { loadConfig } = require('./agent/llm.js');

/* ============ 参数 ============ */

function parseArgs(argv) {
  const a = { target: null, out: null, batch: false, quiet: false, json: false, tools: false };
  const rest = argv.slice(2);
  for (let i = 0; i < rest.length; i++) {
    const x = rest[i];
    if (x === '--out' || x === '-o') a.out = rest[++i];
    else if (x === '--batch') a.batch = true;
    else if (x === '--quiet' || x === '-q') a.quiet = true;
    else if (x === '--json') a.json = true;
    else if (x === '--tools') a.tools = true;
    else if (x === '--help' || x === '-h') a.help = true;
    else if (!x.startsWith('-')) a.target = x;
  }
  return a;
}

/* ============ 主流程 ============ */

(async () => {
  const args = parseArgs(process.argv);

  if (args.help) return help();

  if (args.tools) {
    console.log('\n可用工具：\n');
    for (const t of listTools()) {
      console.log(`  ${t.name}`);
      console.log(`    ${t.description}`);
      const ps = Object.entries(t.parameters || {});
      if (ps.length) {
        for (const [k, v] of ps) {
          console.log(`    - ${k}${v.required ? '（必填）' : ''}：${v.description || v.type}`);
        }
      }
      console.log('');
    }
    return;
  }

  if (!args.target) return help();

  const cfg = loadConfig();
  const target = path.resolve(args.target);
  if (!fs.existsSync(target)) {
    console.error(`路径不存在：${target}`);
    process.exitCode = 1;
    return;
  }

  const outDir = path.resolve(args.out || path.join(__dirname, '..', 'output', 'agent'));
  fs.mkdirSync(outDir, { recursive: true });

  const isDir = fs.statSync(target).isDirectory();
  const batchMode = args.batch || isDir;

  console.log('');
  console.log(`文档处理 Agent`);
  console.log(`  模式：${cfg.enabled ? `在线（${cfg.model}）` : '离线（确定性规划）'}`);
  console.log(`  目标：${target}`);
  console.log('');

  if (!cfg.enabled) {
    console.log(`  提示：未配置 AGENT_API_KEY，使用离线确定性模式。`);
    console.log(`        流程与在线模式相同，只是决策由固定规则完成，不调用大模型。\n`);
  }

  if (batchMode) {
    const batch = await runBatch(target, { verbose: !args.quiet });
    const md = toMarkdown(batch);
    const stamp = ts();
    const mdPath = path.join(outDir, `批量报告-${stamp}.md`);
    const jsonPath = path.join(outDir, `批量报告-${stamp}.json`);

    fs.writeFileSync(mdPath, md, 'utf8');
    fs.writeFileSync(jsonPath, JSON.stringify(batch, null, 2), 'utf8');

    console.log(`\n${'─'.repeat(58)}`);
    console.log(`处理完成：${batch.fileCount} 份文档`);
    const ok = batch.results.filter((r) => r.ok);
    const need = ok.filter((r) => r.review && r.review.failures > 0);
    console.log(`  成功 ${ok.length} 份，需处理 ${need.length} 份`);
    console.log('─'.repeat(58));
    console.log(`\n报告：${mdPath}`);
    console.log(`轨迹：${jsonPath}\n`);
    return;
  }

  // 单文档
  const r = await runAgent(target, { verbose: !args.quiet });

  const stamp = ts();
  const base = path.basename(target, path.extname(target));
  const mdPath = path.join(outDir, `${base}-agent-${stamp}.md`);
  const jsonPath = path.join(outDir, `${base}-agent-${stamp}.json`);

  const md = singleToMarkdown(r);
  fs.writeFileSync(mdPath, md, 'utf8');
  fs.writeFileSync(jsonPath, JSON.stringify(r, null, 2), 'utf8');

  console.log(`\n${'─'.repeat(58)}`);
  console.log(r.finalText);
  console.log('─'.repeat(58));
  console.log(`\n轨迹：${r.stats.stepCount} 步，${r.stats.durationMs}ms，使用工具 ${r.stats.toolsUsed.join(' → ')}`);
  console.log(`\n结果：${mdPath}`);
  console.log(`轨迹：${jsonPath}\n`);
})();

/* ============ 输出格式 ============ */

function singleToMarkdown(r) {
  const L = [];
  L.push(`# 文档处理 Agent 结果`);
  L.push('');
  L.push(`**模式**：${r.mode === 'online' ? '在线（LLM 决策）' : '离线（确定性规划）'}`);
  L.push('');
  if (r.parsed) {
    L.push(`## 文档`);
    L.push('');
    L.push(`| 项 | 值 |`);
    L.push(`|---|---|`);
    L.push(`| 文件名 | ${r.parsed.filename} |`);
    L.push(`| 格式 | ${r.parsed.format.toUpperCase()} |`);
    L.push(`| 页数 | ${r.parsed.pageCount || '—'} |`);
    L.push(`| 字数 | ${r.parsed.charCount} |`);
    L.push('');
  }
  if (r.classification) {
    L.push(`## 分类`);
    L.push('');
    L.push(`**${r.classification.type}**（置信度：${r.classification.confidence}）`);
    if (r.classification.matched.length) {
      L.push(`依据：${r.classification.matched.join('、')}`);
    }
    L.push('');
  }
  if (r.fields && Object.keys(r.fields.found).length) {
    L.push(`## 提取字段`);
    L.push('');
    L.push(`| 字段 | 值 |`);
    L.push(`|---|---|`);
    for (const [k, v] of Object.entries(r.fields.found)) L.push(`| ${k} | ${v} |`);
    L.push('');
    if (r.fields.missing.length) {
      L.push(`未找到：${r.fields.missing.join('、')}`);
      L.push('');
    }
  }
  if (r.review) {
    L.push(`## 规则审查`);
    L.push('');
    L.push(`**结论：${r.review.overall}**（共 ${r.review.total} 项）`);
    L.push('');
    if (r.review.failures.length) {
      L.push(`| 检查项 | 结论 | 说明 | 位置 |`);
      L.push(`|---|---|---|---|`);
      for (const f of r.review.failures) {
        L.push(`| ${f.title} | ${f.level === 'fail' ? '不符合' : '未找到'} | ${(f.note || '').replace(/\|/g, '\\|')} | ${f.location || '—'} |`);
      }
      L.push('');
    }
  }
  L.push(`## 执行轨迹`);
  L.push('');
  L.push(`| # | 工具 | 原因 | 结果 | 耗时 |`);
  L.push(`|---|---|---|---|---|`);
  for (const s of r.trajectory.filter((x) => x.type === 'tool')) {
    L.push(`| ${s.index} | ${s.tool} | ${s.reason} | ${s.ok ? '成功' : '失败：' + s.error} | ${s.durationMs}ms |`);
  }
  L.push('');
  L.push(`## 总结`);
  L.push('');
  L.push(r.finalText);
  return L.join('\n');
}

function help() {
  console.log(`
文档处理 Agent —— 自动分类、提取字段、按规则审查，并记录完整轨迹

用法：
  node agent.js <文件|目录> [选项]
  node agent.js --tools

选项：
  -o, --out <目录>   输出目录（默认 ./output/agent）
      --batch        强制批处理（目录自动批处理）
  -q, --quiet        隐藏每一步的详细输出
      --tools        列出可用工具
  -h, --help         显示帮助

环境变量（可选）：
  AGENT_API_KEY      LLM API key，不配则用离线确定性模式
  AGENT_BASE_URL     接口地址，默认 https://api.deepseek.com/v1
  AGENT_MODEL        模型名，默认 deepseek-chat
  AGENT_OFFLINE=1    强制离线模式

示例：
  node agent.js 计算书.pdf
  node agent.js ./documents --batch
  AGENT_API_KEY=sk-xxx node agent.js 计算书.pdf
`);
}

function ts() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
}
