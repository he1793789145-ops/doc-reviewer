'use strict';
/**
 * LLM 适配层
 *
 * 支持两种模式：
 * 1. online —— 调用 OpenAI 兼容接口（DeepSeek / OpenAI / Moonshot / 本地 Ollama 都走这个协议）
 * 2. offline —— 没有 API key 时的确定性回退，用固定策略完成同样的任务
 *
 * 为什么要有 offline 模式：
 * Agent 的价值是「决策」，但如果演示必须依赖外部 key，那它就没法自证。
 * offline 模式保证：任何人 clone 下来、不配 key，也能看到完整流程跑通。
 * 这也是「可验证」的一部分——不是「我这儿能跑」。
 */

const https = require('node:https');
const http = require('node:http');

/* ============ 配置读取 ============ */

function loadConfig() {
  // 优先环境变量，其次 .env 文件
  const env = { ...process.env };

  const envFile = process.env.AGENT_ENV_FILE;
  if (envFile && require('node:fs').existsSync(envFile)) {
    for (const line of require('node:fs').readFileSync(envFile, 'utf8').split('\n')) {
      const m = /^\s*([A-Z_]+)\s*=\s*(.+?)\s*$/.exec(line);
      if (m && !env[m[1]]) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }

  const apiKey = env.AGENT_API_KEY || env.DEEPSEEK_API_KEY || env.OPENAI_API_KEY || '';
  return {
    apiKey,
    baseUrl: env.AGENT_BASE_URL || 'https://api.deepseek.com/v1',
    model: env.AGENT_MODEL || 'deepseek-chat',
    enabled: Boolean(apiKey) && env.AGENT_OFFLINE !== '1',
  };
}

/* ============ HTTP 调用 ============ */

function postJson(urlStr, headers, body, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const data = JSON.stringify(body);

    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try { resolve(JSON.parse(buf)); }
            catch { reject(new Error(`响应不是 JSON：${buf.slice(0, 200)}`)); }
          } else {
            reject(new Error(`HTTP ${res.statusCode}：${buf.slice(0, 400)}`));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('LLM 请求超时')));
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

/* ============ 对话接口 ============ */

/**
 * 发起一次对话。messages 是 OpenAI 格式。
 * 返回 { content, toolCalls, usage, mode }
 */
async function chat(messages, options = {}) {
  const cfg = loadConfig();

  if (!cfg.enabled) {
    return { mode: 'offline', content: null, toolCalls: [], usage: null };
  }

  const body = {
    model: cfg.model,
    messages,
    temperature: options.temperature ?? 0.2,
    max_tokens: options.maxTokens ?? 2000,
  };

  if (options.tools && options.tools.length) {
    body.tools = options.tools;
    body.tool_choice = 'auto';
  }

  const res = await postJson(
    `${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`,
    { Authorization: `Bearer ${cfg.apiKey}` },
    body
  );

  const choice = res.choices && res.choices[0];
  const msg = choice && choice.message;

  return {
    mode: 'online',
    model: cfg.model,
    content: (msg && msg.content) || null,
    toolCalls: (msg && msg.tool_calls) || [],
    usage: res.usage || null,
  };
}

/* ============ offline 决策器 ============ */

/**
 * 没有 LLM 时的确定性规划器。
 *
 * 它不是「假装有 AI」，而是把 Agent 的决策规则写死：
 * 按文档类型决定先调什么、后调什么。这样流程本身仍然可演示、可验证，
 * 也能用来对比「有 LLM 和没 LLM 时决策差在哪」。
 */
function offlinePlan(state) {
  const done = new Set(state.steps.map((s) => s.tool));

  // 阶段 1：必须解析
  if (!done.has('parse_document')) {
    return { tool: 'parse_document', args: { path: state.target }, reason: '尚未解析文档' };
  }

  const parsed = state.steps.find((s) => s.tool === 'parse_document');
  if (!parsed || !parsed.ok) return null;

  // 阶段 2：分类
  if (!done.has('classify_document')) {
    return { tool: 'classify_document', args: { text: parsed.result.text }, reason: '先确定文档类型，才能选规则集' };
  }

  // 阶段 3：按类型提取字段
  if (!done.has('extract_fields')) {
    return { tool: 'extract_fields', args: { text: parsed.result.text }, reason: '提取关键字段' };
  }

  // 阶段 4：按类型选规则集审查
  if (!done.has('review_with_rules')) {
    const cls = state.steps.find((s) => s.tool === 'classify_document' && s.ok);
    const type = cls ? cls.result.type : '其他';

    // 类型 → 规则集映射。没有对应规则集的类型跳过审查（不硬套）。
    const ruleSetByType = {
      结构计算书: '结构计算书',
      检测报告: '实验报告',
    };
    const ruleSet = ruleSetByType[type];

    if (!ruleSet) {
      return null; // 该类型没有对应规则集，跳过审查
    }
    return {
      tool: 'review_with_rules',
      args: { text: parsed.result.text, ruleSet },
      reason: `类型为${type}，使用「${ruleSet}」规则集`,
    };
  }

  return null; // 流程结束
}

module.exports = { chat, loadConfig, offlinePlan };
