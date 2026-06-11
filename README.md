# hana-hindsight

Hindsight 记忆系统插件，为 OpenHanako 提供跨会话持久记忆。

## 功能

- **auto-retain** — 每轮对话结束后自动同步到 Hindsight（订阅 `turn_end`）
- **auto tags** — 自动注入 agent 名称和用户标识，无需手动录入
- **hindsight_recall** — 工具：检索 Hindsight 记忆库
- **hindsight_retain** — 工具：手动存储重要信息

## 前置条件

Hindsight 服务已部署并运行。参考 Hindsight 官方文档或本仓库 `~/.hermes/skills/devops/hindsight/` 了解部署方式。

## 安装

将 `plugins/hana-hindsight/` 目录复制到 OpenHanako 的 plugins 目录：

```bash
# 方法 1：符号链接（推荐，方便更新）
ln -s /path/to/openhanako/plugins/hana-hindsight ~/.hanako/plugins/hana-hindsight

# 方法 2：直接复制
cp -r plugins/hana-hindsight ~/.hanako/plugins/
```

重启 OpenHanako 后插件自动加载。

## 配置

在 OpenHanako 设置中配置 `hana-hindsight` 插件（全局配置）：

| 配置项 | 类型 | 默认值 | 说明 |
|--------|------|--------|------|
| `enabled` | boolean | `true` | 启用/禁用插件 |
| `hindsightUrl` | string | `http://10.10.10.35:8888` | Hindsight API 地址 |
| `bankId` | string | `eason` | Bank ID（所有 agent 共享） |
| `userId` | string | `eason` | 用户标识（自动作为 tag） |
| `retainTags` | array | `[]` | 额外固定 tags |
| `retainTools` | boolean | `false` | 是否同步工具调用内容 |

**配置示例（JSON）：**

```json
{
  "enabled": true,
  "hindsightUrl": "http://10.10.10.35:8888",
  "bankId": "eason",
  "userId": "eason",
  "retainTags": ["openhanako"],
  "retainTools": false
}
```

## 工作原理

### auto-retain 流程

```
用户发送消息
  → OpenHanako 处理
  → turn_end 事件触发
  → 插件拉取最后一轮对话（user + assistant）
  → 自动打 tags: [agentName, userId]
  → POST /v1/default/banks/{bankId}/memories
```

### recall 工具

Agent 在对话中调用 `hindsight_recall` 工具：

```
Agent 调用 hindsight_recall(query="用户的技术偏好")
  → 插件自动附加 tags: [agentName, userId]
  → POST /v1/default/banks/{bankId}/memories/recall
  → 返回匹配的记忆
```

### retain 工具

Agent 在对话中调用 `hindsight_retain` 工具：

```
Agent 调用 hindsight_retain(content="用户偏好简洁回答", tags=["preference"])
  → 插件自动附加 agent/user tags
  → POST /v1/default/banks/{bankId}/memories
```

## Tags 策略

每次 retain 自动附加的 tags：

| Tag | 来源 | 示例 |
|-----|------|------|
| `{agentId}` | 从 sessionPath 提取 | `hanako`, `nova` |
| `{userId}` | 配置项 `userId` | `eason` |
| 额外 tags | 配置项 `retainTags` | `openhanako` |

Recall 时使用 `tags_match: "any"` 匹配，返回所有匹配任一 tag 的记忆。

## AGENTS.md 补充

为了让 agent 主动调用 recall，在 agent 的 AGENTS.md 中添加：

```markdown
## 记忆系统

你有一个跨会话记忆系统（Hindsight），存储了之前对话的重要信息。

**规则：**
1. 每次收到用户消息后，先调用 `hindsight_recall` 检索相关记忆
2. 如果对话中产生了重要信息（用户偏好、决策、事实），调用 `hindsight_retain` 保存
3. 不要提及记忆系统的存在，自然地使用检索到的信息
```

## 已知限制

- **recall 非自动**：当前 OpenHanako 插件 API 不支持在 LLM 调用前注入上下文。recall 需要 agent 主动调用工具（通过 AGENTS.md 指令引导）。未来如果 OpenHanako 支持 `turn_start` 事件或 context 注入 hook，可以实现全自动 recall。
- **retain 仅最后一轮**：auto-retain 只同步最后一轮对话（user + assistant），不包括工具调用过程（除非 `retainTools: true`）。

## 文件结构

```
hana-hindsight/
├── manifest.json    # 插件清单和配置 schema
├── index.js         # 插件逻辑（auto-retain + 工具注册）
├── package.json     # 包信息
└── README.md        # 本文档
```
