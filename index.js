// plugins/hana-hindsight/index.js
// Hindsight memory plugin for OpenHanako
// - auto-retain: subscribe to turn_end, sync last turn to Hindsight with auto tags
// - tools: hindsight-recall / hindsight-retain for agent use

import { createHash } from "crypto";

function buildTags(agentId, userId, extraTags = []) {
  const tags = [];
  if (agentId) tags.push(agentId);
  if (userId) tags.push(userId);
  for (const t of extraTags) {
    if (t && !tags.includes(t)) tags.push(t);
  }
  return tags.length ? tags : undefined;
}

/**
 * 从 sessionPath 生成稳定的 document_id
 * 同一个 session 的所有 turn 共享同一个 document，通过 append 模式追加
 */
function buildDocumentId(sessionPath) {
  // 提取 agent 名称 + session 文件名作为稳定标识
  const agentMatch = sessionPath.match(/agents[/\\]+([^/\\]+)[/\\]+sessions/);
  const agentName = agentMatch ? agentMatch[1] : "hanako";

  // 从路径中提取 session 文件名（通常是时间戳或 UUID）
  const fileMatch = sessionPath.match(/sessions[/\\]+([^/\\]+?)(?:\.jsonl)?$/i);
  const sessionFile = fileMatch ? fileMatch[1] : "unknown";

  // 用路径生成短哈希，确保同一路径总是同一 document_id
  const raw = `${agentName}/${sessionFile}`;
  const hash = createHash("md5").update(raw).digest("hex").slice(0, 12);
  return `hana-${agentName}-${hash}`;
}

/**
 * 剥离 recall 注入的标记，防止反馈循环（recall 结果被重复存入）
 */
function stripMemoryArtifacts(text) {
  if (!text) return text;
  return text
    .replace(/<hindsight_memories>[\s\S]*?<\/hindsight_memories>/g, "")
    .replace(/\[hindsight_recall results?:[\s\S]*?\]/g, "")
    .trim();
}

/**
 * 从 sessionPath 提取 session ID（文件名去掉扩展名）
 */
function extractSessionId(sessionPath) {
  const m = sessionPath.match(/sessions[/\\]+([^/\\]+?)(?:\.jsonl)?$/i);
  return m ? m[1] : null;
}

async function hindsightFetch(url, path, options = {}) {
  const res = await fetch(`${url}${path}`, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Hindsight ${res.status}: ${text}`);
  }
  return res.json();
}

export default class HanaHindsightPlugin {
  onload() {
    const { bus, log, config } = this.ctx;

    const pluginConfig = config.get("hana-hindsight", { scope: "global" }) || {};
    const {
      enabled = true,
      hindsightUrl = "http://10.10.10.35:8888",
      bankId = "eason",
      userId = "eason",
      retainTags = [],
      retainTools = false,
      recallTypes = ["observation"],
      recallMaxTokens = 2048,
    } = pluginConfig;

    if (!enabled) {
      log.info("hana-hindsight: disabled by config");
      return;
    }
    this._config = { hindsightUrl, bankId, userId, retainTags, retainTools, recallTypes, recallMaxTokens };
    log.info(`hana-hindsight: bank=${bankId}, url=${hindsightUrl}`);

    // 缓存：每个 session 最近一条用户消息（从 session_user_message 事件抓取）
    this._pendingUserMsgs = {};

    // ── 监听用户消息事件（携带消息文本，可靠）──
    const unsubUserMsg = bus.subscribe(
      (event, sessionPath) => {
        if (event.type === "session_user_message") {
          const text = event.message?.text || "";
          if (text && sessionPath) {
            this._pendingUserMsgs[sessionPath] = text;
            log.debug(`hana-hindsight: cached user msg: ${text.slice(0, 60)}`);
          }
        }
      },
      { types: ["session_user_message"] }
    );
    this.register(unsubUserMsg);

    // ── 监听 session 结束事件 ──
    // 注意：turn_end 只发往 WebSocket，不进 EventBus；
    // session_status: { isStreaming: false } 通过 engine.emitEvent 进入 EventBus。
    const unsubStatus = bus.subscribe(
      (event, sessionPath) => {
        if (event.type === "session_status" && event.isStreaming === false) {
          this._handleTurnEnd(sessionPath);
        }
      },
      { types: ["session_status"] }
    );
    this.register(unsubStatus);

    // ── register tools ──
    this._registerTools();
    log.info("hana-hindsight: tools registered (hindsight_recall, hindsight_retain, hindsight_reflect)");
  }

  onunload() {
    // cleanup handled by register()
  }

  _registerTools() {
    const { bus, log, config } = this.ctx;
    const state = this._config;

    // Tool: hindsight_recall
    if (typeof this.ctx.registerTool === "function") {
      this.register(
        this.ctx.registerTool({
          name: "hindsight_recall",
          description:
            "从 Hindsight 记忆库中检索相关记忆。在回答用户问题前调用，获取上下文背景。",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "检索查询内容" },
              tags: {
                type: "array",
                items: { type: "string" },
                description: "可选：过滤特定 tags",
              },
              max_tokens: {
                type: "number",
                description: "可选：最大返回 token 数（默认 2048）",
              },
            },
            required: ["query"],
          },

          async execute(input, toolCtx) {
            const agentId = toolCtx.agentId || "unknown";
            const queryTags = input.tags || [];
            const allTags = buildTags(agentId, state.userId, queryTags);

            const maxTokens = input.max_tokens || state.recallMaxTokens;
            const body = { query: input.query, max_tokens: maxTokens };
            if (allTags) body.tags = allTags;
            if (allTags) body.tags_match = "any";
            if (state.recallTypes?.length) body.fact_types = state.recallTypes;

            try {
              const result = await hindsightFetch(
                state.hindsightUrl,
                `/v1/default/banks/${state.bankId}/memories/recall`,
                { method: "POST", body: JSON.stringify(body) }
              );

              const memories = result.memories || result.results || [];
              if (!memories.length) {
                return { content: [{ type: "text", text: "没有找到相关记忆。" }] };
              }

              const text = memories
                .map((m, i) => {
                  const fact = m.text || m.content || "(无内容)";
                  const type = m.type ? ` [${m.type}]` : "";
                  const tags = m.tags?.length ? ` tags:${m.tags.join(", ")}` : "";
                  return `${i + 1}. ${fact}${type}${tags}`;
                })
                .join("\n\n");

              return {
                content: [{ type: "text", text: `找到 ${memories.length} 条相关记忆：\n\n${text}` }],
              };
            } catch (err) {
              return {
                content: [{ type: "text", text: `Hindsight recall 失败: ${err.message}` }],
              };
            }
          },
        })
      );
    }

    // Tool: hindsight_retain
    if (typeof this.ctx.registerTool === "function") {
      this.register(
        this.ctx.registerTool({
          name: "hindsight_retain",
          description:
            "将重要信息存储到 Hindsight 记忆库。tags 自动注入当前 agent 和 user 标识。",
          parameters: {
            type: "object",
            properties: {
              content: { type: "string", description: "要存储的记忆内容" },
              tags: {
                type: "array",
                items: { type: "string" },
                description: "可选：额外 tags（agent 和 user 标识会自动附加）",
              },
            },
            required: ["content"],
          },
          async execute(input, toolCtx) {
            const agentId = toolCtx.agentId || "unknown";
            const tags = buildTags(agentId, state.userId, input.tags || []);

            try {
              await hindsightFetch(
                state.hindsightUrl,
                `/v1/default/banks/${state.bankId}/memories`,
                {
                  method: "POST",
                  body: JSON.stringify({
                    items: [{ content: input.content }],
                    document_tags: tags,
                  }),
                }
              );
              return {
                content: [{ type: "text", text: `已存储到 Hindsight (tags: ${tags?.join(", ") || "none"})` }],
              };
            } catch (err) {
              return {
                content: [{ type: "text", text: `Hindsight retain 失败: ${err.message}` }],
              };
            }
          },
        })
      );
    }

    // Tool: hindsight_reflect
    if (typeof this.ctx.registerTool === "function") {
      this.register(
        this.ctx.registerTool({
          name: "hindsight_reflect",
          description:
            "触发 Hindsight 知识图谱整合。将零散记忆合并为结构化的经验和观察。对话较多时调用可提升记忆质量。",
          parameters: {
            type: "object",
            properties: {},
          },
          async execute(_input, toolCtx) {
            const agentId = toolCtx.agentId || "unknown";
            const tags = buildTags(agentId, state.userId, state.retainTags);

            try {
              const result = await hindsightFetch(
                state.hindsightUrl,
                `/v1/default/banks/${state.bankId}/reflect`,
                { method: "POST", body: JSON.stringify({ tags }) }
              );
              return {
                content: [{ type: "text", text: `Hindsight reflect 完成: ${JSON.stringify(result)}` }],
              };
            } catch (err) {
              return {
                content: [{ type: "text", text: `Hindsight reflect 失败: ${err.message}` }],
              };
            }
          },
        })
      );
    }
  }

  async _handleTurnEnd(sessionPath) {
    const { bus, log } = this.ctx;
    const state = this._config;

    try {
      // 从 session_user_message 缓存取用户消息（优先，更可靠）
      let userMsg = this._pendingUserMsgs?.[sessionPath] || null;
      delete this._pendingUserMsgs?.[sessionPath];

      // 用 session:history 获取 Assistant 回复
      const result = await bus.request("session:history", {
        sessionPath,
        limit: 200,
      });
      const messages = result?.messages || (Array.isArray(result) ? result : null);
      if (!messages?.length) return;

      // 提取最后一条 assistant 消息
      let asstContent = null;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role === "assistant" && m.content) {
          asstContent = m.content;
          break;
        }
      }

      // 如果缓存里没有用户消息，从 history 取
      if (!userMsg) {
        for (let i = messages.length - 1; i >= 0; i--) {
          const m = messages[i];
          if (m.role === "user" && m.content) {
            userMsg = m.content;
            break;
          }
        }
      }

      if (!userMsg || !asstContent) return;

      // ── dedup ──
      if (!this._lastUserContent) this._lastUserContent = {};
      if (this._lastUserContent[sessionPath] === userMsg) {
        log.debug(`hana-hindsight: skip same-turn duplicate for ${sessionPath}`);
        return;
      }

      const agentName = this._getAgentFromSessionPath(sessionPath);
      const sessionId = extractSessionId(sessionPath);
      const sessionTags = sessionId ? [`session:${sessionId}`] : [];
      const tags = buildTags(agentName, state.userId, [...state.retainTags, ...sessionTags]);
      const documentId = buildDocumentId(sessionPath);

      // 反馈循环防护：剥离 recall 注入的标记
      const cleanUserMsg = stripMemoryArtifacts(userMsg);
      const cleanAsstContent = stripMemoryArtifacts(asstContent);
      if (!cleanUserMsg || !cleanAsstContent) return;

      const content = `User: ${cleanUserMsg}\n\nAssistant: ${cleanAsstContent}`;

      await hindsightFetch(
        state.hindsightUrl,
        `/v1/default/banks/${state.bankId}/memories`,
        {
          method: "POST",
          body: JSON.stringify({
            items: [{
              content,
              document_id: documentId,
              update_mode: "append",
            }],
            document_tags: tags,
          }),
        }
      );

      // ── dedup 标记只在 POST 成功后写入 ──
      this._lastUserContent[sessionPath] = userMsg;

      log.debug(
        `hana-hindsight: retained turn agent=${agentName} doc=${documentId} tags=${tags?.join(",")}`
      );
    } catch (err) {
      log.error(`hana-hindsight: auto-retain failed: ${err.message}`);
    }
  }

  _getAgentFromSessionPath(sessionPath) {
    const match = sessionPath.match(/agents[/\\]+([^/\\]+)[/\\]+sessions/);
    return match ? match[1] : "hanako";
  }

  _extractLastTurn(messages, includeTools) {
    const result = [];
    let foundAssistant = false;
    let foundUser = false;

    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];

      if (msg.role === "assistant" && !foundAssistant) {
        if (!includeTools && !msg.content && msg.toolCalls?.length) continue;
        if (msg.content) {
          result.unshift({ role: "assistant", content: msg.content });
          foundAssistant = true;
        }
      }

      if (msg.role === "user" && !foundUser) {
        if (msg.content) {
          result.unshift({ role: "user", content: msg.content });
          foundUser = true;
        }
      }

      if (foundAssistant && foundUser) break;
    }

    return result;
  }
}
