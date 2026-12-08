'use strict';
/**
 * Agent 执行器：ReAct 循环 + 轨迹记录
 *
 * 核心设计：每一步都记录「为什么调这个工具、传了什么、返回什么、花了多久」。
 * 这不是日志，是审计轨迹——它让「Agent 做了什么」变成可复核的事实，
 * 而不是「模型觉得自己做了」。
 */

const { listTools, runTool } = require('./tools.js');
const { chat, loadConfig, offlinePlan } = require('./llm.js');

const MAX_STEPS = 12;

/* ============ 系统提示 ============ */

function buildSystemPrompt() {
  return `你是一个文档处理 Agent。你的任务是把一份文档处理成结构化审查结果。

你有这些工具可用。请按需调用，一次调一个，拿到结果再决定下一步：
- parse_document：解析文件，拿到全文。必须最先调用。
- classify_document：判断文档类型。
- extract_fields：提取关键字段。
- review_with_rules：按规则审查。

工作原则：
1. 先解析，再分类，然后根据类型决定用什么规则。
2. 不要凭猜测填写字段值——只用工具返回的结果。
3. 工具返回错误时，说明错误并决定是否可以绕过（例如没有对应规则集就跳过审查）。
4. 流程走完就停止，用一段话总结你做了什么、发现了什么。

不要编造工具没返回的数据。`;
}

/* ============ 轨迹记录 ============ */

function makeRecorder() {
  const steps = [];
  const started = Date.now();

  return {
    steps,
    record(entry) {
      steps.push({
        index: steps.length + 1,
        at: new Date().toISOString(),
        ...entry,
      });
    },
    summary() {
      return {
        stepCount: steps.length,
        durationMs: Date.now() - started,
        toolsUsed: [...new Set(steps.filter((s) => s.tool).map((s) => s.tool))],
        errors: steps.filter((s) => s.ok === false).length,
      };
    },
  };
}

/**
 * 执行器内部的步骤记录：保存完整结果，供后续步骤直接使用。
 * 与轨迹（trajectory）分开——轨迹可以截断，数据不能。
 */
function recordStep(state, entry) {
  state.steps.push(entry);
  return entry;
}

/** 取某个工具最近一次成功结果（完整版） */
function lastOk(state, tool) {
  for (let i = state.steps.length - 1; i >= 0; i--) {
    const s = state.steps[i];
    if (s.tool === tool && s.ok) return s.result;
  }
  return null;
}

/* ============ 单文档 Agent 运行 ============ */

/**
 * @param {string} target 文件路径
 * @param {object} opts { verbose, maxSteps }
 * @returns 完整运行结果（含轨迹）
 */
async function runAgent(target, opts = {}) {
  const cfg = loadConfig();
  const verbose = opts.verbose !== false;
  const maxSteps = opts.maxSteps || MAX_STEPS;
  const rec = makeRecorder();

  const mode = cfg.enabled ? 'online' : 'offline';
  rec.record({ type: 'start', target, mode, model: cfg.model || null });

  const state = { target, steps: [] };
  let degraded = false; // LLM 失败后的降级标记，会写进结果

  // 在线模式用 LLM 决策，离线模式用确定性规划器
  let messages = null;
  if (mode === 'online') {
    messages = [
      { role: 'system', content: buildSystemPrompt() },
      { role: 'user', content: `请处理这个文件：${target}` },
    ];
  }

  const toolsForLLM = listTools().map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: {
        type: 'object',
        properties: t.parameters || {},
        required: Object.entries(t.parameters || {})
          .filter(([, v]) => v.required)
          .map(([k]) => k),
      },
    },
  }));

  for (let i = 0; i < maxSteps; i++) {
    let decision;

    if (mode === 'online') {
      let res;
      try {
        res = await chat(messages, { tools: toolsForLLM });
      } catch (e) {
        // LLM 不可用时优雅降级，而不是让整个流程崩掉。
        // 记录原因，然后切到确定性规划继续跑完——用户至少能拿到结果。
        rec.record({ type: 'llm_error', content: e.message });
        if (verbose) {
          console.log(`  ! LLM 调用失败：${e.message}`);
          console.log(`    降级为确定性规划，继续完成剩余步骤\n`);
        }
        degraded = true;
        for (;;) {
          const d = offlinePlan({ target, steps: state.steps });
          if (!d) break;
          const t0 = Date.now();
          const out = await runTool(d.tool, d.args);
          const ms = Date.now() - t0;
          const entry = {
            index: state.steps.length + 1,
            tool: d.tool,
            args: d.args,
            reason: `${d.reason}（降级模式）`,
            ok: out.ok,
            error: out.ok ? null : out.error,
            durationMs: ms,
            result: out.ok ? out.result : null,
          };
          recordStep(state, entry);
          rec.record({
            type: 'tool',
            tool: d.tool,
            args: sanitizeArgs(d.args),
            reason: entry.reason,
            ok: out.ok,
            error: entry.error,
            durationMs: ms,
            result: out.ok ? compactResult(out.result) : null,
          });
          if (verbose) console.log(`  ${out.ok ? '✓' : '✗'} [${state.steps.length}] ${d.tool} (${ms}ms) — ${entry.reason}`);
        }
        const summary = buildOfflineSummary(state);
        rec.record({ type: 'final', content: summary });
        return finalize(rec, state, summary, mode, degraded);
      }

      if (res.toolCalls.length) {
        const tc = res.toolCalls[0];
        let args = {};
        try { args = JSON.parse(tc.function.arguments || '{}'); }
        catch { args = {}; }
        decision = { tool: tc.function.name, args, reason: 'LLM 决定', rawId: tc.id };
        messages.push({ role: 'assistant', content: res.content, tool_calls: res.toolCalls });
      } else {
        rec.record({ type: 'final', content: res.content });
        return finalize(rec, state, res.content, mode, degraded);
      }
    } else {
      // 离线规划器需要完整数据，用 state 而不是轨迹
      decision = offlinePlan({ target, steps: state.steps });
      if (!decision) {
        const summary = buildOfflineSummary(state);
        rec.record({ type: 'final', content: summary });
        return finalize(rec, state, summary, mode, degraded);
      }
    }

    // 执行工具
    const t0 = Date.now();
    const out = await runTool(decision.tool, decision.args);
    const ms = Date.now() - t0;

    // 数据层：保留完整结果
    const stepEntry = {
      index: state.steps.length + 1,
      tool: decision.tool,
      args: decision.args,
      reason: decision.reason,
      ok: out.ok,
      error: out.ok ? null : out.error,
      durationMs: ms,
      result: out.ok ? out.result : null,
    };
    recordStep(state, stepEntry);

    // 轨迹层：可以截断，只用于展示与审计
    rec.record({
      type: 'tool',
      tool: decision.tool,
      args: sanitizeArgs(decision.args),
      reason: decision.reason,
      ok: out.ok,
      error: out.ok ? null : out.error,
      durationMs: ms,
      result: out.ok ? compactResult(out.result) : null,
    });

    if (verbose) {
      const icon = out.ok ? '✓' : '✗';
      console.log(`  ${icon} [${i + 1}] ${decision.tool} (${ms}ms) — ${decision.reason}`);
      if (!out.ok) console.log(`      错误：${out.error}`);
    }

    // 在线模式要把工具结果回填给 LLM
    if (mode === 'online') {
      messages.push({
        role: 'tool',
        tool_call_id: decision.rawId,
        content: JSON.stringify(out.ok ? compactResult(out.result) : { error: out.error }).slice(0, 6000),
      });
    }
  }

  rec.record({ type: 'max_steps', content: `达到 ${maxSteps} 步上限` });
  return finalize(rec, state, '达到步数上限，流程未完成', mode);
}

/* ============ 结果整理 ============ */

function finalize(rec, state, finalText, mode, degraded = false) {
  const get = (tool) => {
    const s = state.steps.find((x) => x.tool === tool && x.ok);
    return s ? s.result : null;
  };

  return {
    mode,
    degraded,
    finalText,
    trajectory: rec.steps,
    stats: rec.summary(),
    // 提取关键产物，方便上层直接用
    parsed: get('parse_document'),
    classification: get('classify_document'),
    fields: get('extract_fields'),
    review: get('review_with_rules'),
  };
}

function buildOfflineSummary(state) {
  const g = (t) => {
    const s = state.steps.find((x) => x.tool === t && x.ok);
    return s ? s.result : null;
  };

  const parsed = g('parse_document');
  const cls = g('classify_document');
  const fields = g('extract_fields');
  const rev = g('review_with_rules');

  if (!parsed) return '解析失败，流程中止。';

  const parts = [
    `已解析 ${parsed.filename}（${parsed.format.toUpperCase()}，${parsed.pageCount ? parsed.pageCount + ' 页，' : ''}${parsed.charCount} 字）。`,
  ];
  if (cls) parts.push(`判定为「${cls.type}」（置信度 ${cls.confidence}，依据：${cls.matched.slice(0, 4).join('、')}）。`);
  if (fields) parts.push(`提取到 ${fields.coverage} 个字段；缺失：${fields.missing.join('、') || '无'}。`);
  if (rev) parts.push(`规则审查结论：${rev.overall}（${rev.total} 项，${rev.failures.length} 项需处理）。`);

  return parts.join('\n');
}

/** 去掉大字段，避免轨迹文件过大 */
function sanitizeArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (typeof v === 'string' && v.length > 200) out[k] = `<${v.length} chars>`;
    else if (Array.isArray(v) && v.length > 5) out[k] = `<array ${v.length}>`;
    else out[k] = v;
  }
  return out;
}

function compactResult(r) {
  if (!r) return null;
  const copy = { ...r };
  if (typeof copy.text === 'string' && copy.text.length > 500) {
    copy.text = copy.text.slice(0, 500) + `…<共 ${copy.text.length} 字>`;
  }
  return copy;
}

module.exports = { runAgent };
