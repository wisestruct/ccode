---
name: cc-haha-architecture
description: 基于源码证据理解本项目的桌面、Server、CLI Agent 与 IM 边界，追踪会话、权限、恢复和持久化链路，或修改这些边界时使用。
---

# cc-haha 架构与主链路

## 作用与限度

这是从当前工作树提炼的按需架构记忆，不是对模型权重或跨会话上下文的自动保存。用于快速建立心智模型、定位代码和验证改动；不要用它替代阅读待修改函数及其调用方。

证据范围是桌面聊天主链路、Server 与 CLI 的边界、权限回传、断线及上下文超限恢复、transcript 与本地索引。没有逐一审计所有 Provider、工具、Adapter、Computer Use、语音、团队和移动端的实现。路径与行号来自源码阅读；行号漂移时按符号重新搜索。所有运行时测试仍需重新执行，不能将“读过测试”写成“测试通过”。

## 一、先看进程，不看目录猜架构

```text
Electron Main ── 窗口、原生能力、Sidecar
      │ preload / desktopHost
React Renderer ── Zustand 投影、用户意图
      │ REST + /ws/:sessionId
Bun Server ── 会话、客户端、CLI 生命周期及事件转发
      │ spawn；CLI 再连接 /sdk/:sessionId
CLI Runtime ── RemoteIO → QueryEngine → query() → Provider / Tools
      ▲
IM Adapters ── 复用 Server / CLI 会话能力，而非另写 Agent 内核
```

- 桌面入口是 Electron，不是仅凭 `desktop/src-tauri/` 目录判断为 Tauri Host：`desktop/package.json:11-12` 声明 Electron main，入口源码为 `desktop/electron/main.ts`。Renderer 的聊天连接由 `desktop/src/api/websocket.ts:79-145` 管理，界面消费集中在 `desktop/src/stores/chatStore.ts:3773-3942` 与 `:5587-5623`。
- Sidecar 不是第二套 Agent：它按 `server`、`cli`、`adapters` 动态导入同一套 runtime，见 `desktop/sidecars/claude-sidecar.ts:128-157`。环境和 argv 必须在 import 前准备好，因为入口存在模块顶层初始化。Computer Use、语音等worker在 `:23-40` 提前分流隔离。
- 该表的 Adapter 分支实际上有 Feishu、Telegram、WeChat、DingTalk、WhatsApp、WeCom、QQ、Slack 八个，见 `desktop/sidecars/claude-sidecar.ts:59-126`。缺凭据的平台可以跳过，不应拖垮同进程的其他平台，见 `:196-228`。
- CLI 通用启动入口从 `bin/claude-haha:7-50` 到 `src/entrypoints/cli.tsx`。桌面对话并不是由 Server 原地调用 Agent：Server 启动 CLI 子进程，CLI 再建立内部 SDK 连接。
- Server 与 CLI 都不应被理解为持久化数据库：前者协调会话和投影，后者执行模型、工具及 transcript 写入。真正修改前先确认目标状态的owner，不要只沿最大的文件修改。

## 二、桌面聊天：完整主链路

以下是默认本地桌面 / WebSocket 回路；Remote Control、CCR v2、Hybrid transport 有独立 feature flag 分支，不要套用这些路径。

1. **用户输入进入会话级 WebSocket。**Renderer 的 `wsManager` 连接 `/ws/:sessionId`，管理员长期 token 可先换一次性 ticket，见 `desktop/src/api/websocket.ts:79-145`。客户端消息与服务端事件以 `src/server/ws/events.ts:39-161` 为协议导航。
2. **Server 区分外部客户端与内部 SDK。**socket 鉴权、连接注册及断线清理入口在 `src/server/ws/handler.ts:1037-1115`。SDK payload 和普通用户输入路由分别在 `:1122-1135`、`:1174-1224`。
3. **用户 turn 先取得执行所有权，再启动 CLI。**active-turn 替换、runtime transition、标题及错误清理由 `handler.ts:1357-1652` 协调。同一 session 的启动 Promise 会合并，见 `:5211-5323`。必须在发送用户消息前注册输出回调，见 `:1599-1623`，否则启动期输出可能丢失。
4. **Server spawn CLI。**`src/server/services/conversationService.ts:855-1064` 决定 resume、worktree 和 CLI 参数；`:1123-1159` 执行 `Bun.spawn`，spawn 失败归类为 `CLI_SPAWN_FAILED`。SDK URL 由 `handler.ts:184` 构造为 `/sdk/${sessionId}`。
5. **CLI URL 选择 remote I/O。**`src/main.tsx:1235-1267` 解析 `--sdk-url` 并自动进入 stream-json、verbose、print 模式；`:2916-2951` 进入 `runHeadless`。`src/cli/print.ts:6271-6305` 选择 `RemoteIO`，而非本地 `StructuredIO`。
6. **RemoteIO 建立双向 transport。**`src/cli/remoteIO.ts:45-117` 将收到的数据写回 SDK input stream，并接管关闭信号；`:178-180` 在回调绑定后连接。默认 WS transport 的选择见 `src/cli/transports/transportUtils.ts:16-44`。不要把 MCP 的 `WebSocketTransport` 或 Remote Control 的桥接路径误当成这条 CLI 会话通道。
7. **Agent 在 CLI 内运行。**`src/QueryEngine.ts:897-908` 消费 `query()`。后者在 `src/query.ts:199-235` 接收模型上下文、权限回调、工具上下文、fallback、`maxTurns`、预算等依赖和显式 State；`:237-357` 用 Async Generator 和 `while (true)` 编排多轮。它不是单个请求函数，也不是递归 ReAct 包装。
8. **输出是流式块，不是一次性答案。**`QueryEngine.ts:918-982` 写 assistant、user、compact boundary 到 messages / transcript，并向 SDK 输出；assistant 写入有保序异步队列（`:947-962`）。Server 在 `conversationService.ts:3085-3233` 解析 SDK JSON、按 ID 鉴重、保留有界诊断信息，再分发输出。
9. **工具权限跨进程往返。**CLI 发 `can_use_tool`；Server 先登记再通知输出回调，在 `handler.ts:5781-5845` 转为 `permission_request/resolved`；Renderer 决策通过 `permission_response` 在 `:2612-2709` 送回 CLI。UI 不是工具权限的权威来源，permission mode 的契约边界见 `src/server/ws/events.ts:155-161`。
10. **失败与终态分离。**CLI `result` 在 `handler.ts:5847-5902` 转为 `message_complete`，通常错误结果还会产生 `error`；主动停止不要显示成普通模型错误。流式 tool partial JSON 若暂不可解析，可等完整 assistant 输入，见 `:5730-5760`，不能把所有 JSON 解析重试都当作 Agent 崩溃。
11. **Renderer 合并流与终态。**`chatStore.ts:5587-5623` 是消息分发入口，`:6778-6834` 将缓冲文本合并为完成消息、设置 idle 和清理 pending 状态。Zustand 是界面投影，不是 Agent state 或 transcript 本身。

## 三、两种恢复不能混为一谈

### A. UI 断开：连接恢复 ≠ 任务取消

- 最后一个界面客户端断开后，只要 foreground turn 或后台任务仍活跃，Server 保留 CLI；活跃工作结束后才进入 idle grace，见 `handler.ts:1284-1342`。孤儿 pending 权限和永不返回的后台任务另有有界清理，见 `:6350-6473`。
- 桌面断线消息可暂存在 `pendingMessages`，重连后重放再发 `sync_state`，见 `desktop/src/api/websocket.ts:131-145` 与 `:203-229`。健康检查是 30 秒 ping、10 秒 pong 超时（`:260-288`），退避从 1 秒起、30 秒封顶（`:306-320`）。队列不等于端到端确认送达或 exactly-once。
- 重连时 Server 重放 pending 权限并发送 `permission_requests_snapshot`，见 `handler.ts:6503-6524`；`sync_state` 返回当前 running / idle 与后台任务 ID，见 `:1252-1261`。
- Renderer 不以旧缓存拼凑断线期间的流：它在重连时清掉 raw partial，见 `desktop/src/stores/chatStore.ts:3864-3918`；收到 `session_state` 后对待完成历史重新装载，running 和 idle 分支不同，见 `:5719-5772`、`:5790-5821`。
- 权限快照会过滤失效请求并同步 turn 状态，见 `chatStore.ts:6697-6764`。它是重连恢复，不是各客户端各留一份权限真相。

### B. 模型 prompt too long：有条件地重建同一次迭代

- `src/query.ts:1157-1337` 处理流式过程中暂存的可恢复 prompt-too-long：先尝试 context-collapse drain，再走 reactive compact 或 fallback compaction；成功后替换 state 并 `continue`，失败则 yield 错误并停止。
- 恢复依赖错误来源、自动压缩和 feature flag，不能泛化成“所有 Provider 错误都会自动压缩”。fallback 重建 streaming attempt 时还要使旧 attempt 失效、清掉旧 tool_use 块并重建 executor，见 `query.ts:719-811`。
- 恢复路径的可注入测试证据在 `src/query/promptTooLongRecovery.test.ts:164-332`，涵盖成功重试、重复过长、失败、停止、关闭自动压缩等。测试存在不等于当前工作树已经执行通过。

### 可选增强层：逐帧 resumable stream

`src/server/ws/resumableStreams.ts:1-18` 的虚拟连接仅对显式携带 stream 参数的客户端启用；普通桌面 socket 原样透传（`:228-233`）。它用服务端帧序号、客户端命令序号和有限缓冲重放，见 `:267-307`。过期、epoch 变化或缓冲出现缺口会拒绝恢复并要求冷同步，见 `:240-250`，不是无限可靠的日志。脱离连接仍会延后 session 清理，这是明确定价的资源成本。

### CLI SDK 通道也有自己的重放契约

`src/cli/transports/WebSocketTransport.ts:665-685` 只缓存在消息中有 UUID 的输出；Bun 重连后缓冲全量重放，依赖 Server 按 UUID 去重，见 `:206-212`。它有 1000 条环形缓冲、默认 10 分钟重连预算（`:22-36`），永久关闭码不重试（`:42-51`）。环形缓冲意味着旧项目可能被覆盖，`send()` 成功也不代表业务处理完成。

## 四、状态所有权与存储分层

| 状态 | 优先观察位置 | 不要误判为 |
| --- | --- | --- |
| 模型循环、attempt、工具执行 | `src/query.ts` | Server 内存中的聊天文本 |
| SDK 输入输出 | `src/cli/remoteIO.ts` | Renderer 直接控制 Provider |
| turn、会话客户端、CLI 进程 | `src/server/ws/handler.ts`、`src/server/services/conversationService.ts` | 与某个 WebSocket 同生共死的任务 |
| 权限决策与 mode | CLI 运行时 | UI 自己批准的本地状态 |
| 流式 UI、连接与历史加载 | `desktop/src/stores/chatStore.ts` | 完整 durable transcript |
| transcript 读取、恢复 | `src/server/services/sessionService.ts:876` 所在服务 | Agent 执行引擎 |
| 搜索用本地索引 | `src/server/services/localIndex/coordinator.ts:80-132` | 唯一事实来源 |

SQLite local index 是 transcript 的派生投影：单个 transcript 失败与整个 SQLite 快照故障被区分处理（`coordinator.ts:120-132`），且有 `rebuild()` 与诊断入口 `src/server/api/diagnostics.ts`。修改索引行为时，保留可重建性和故障隔离；修改历史行为时，不得绕过 transcript 只更新 SQLite。

Server 在 `Bun.serve` 后才启动索引，见 `src/server/index.ts:567-572`。`/health` 独立于索引、迁移和鉴权，见 `:618-638`；普通请求仍可能等待索引。因此“健康”不等于“所有请求 ready”，也不能说索引完全无人等待。

## 五、可迁移的设计原则（含成立条件与代价）

1. **以副作用和状态所有权划分进程。**解决窗口、会话协调、模型工具副作用各自演化的问题。适合有独立原生权限与长任务生命周期的本地 Agent；代价是协议、鉴权、竞态和调试链更长，不能为很小的单机工具照搬。
2. **分离连接生命周期与任务生命周期，并以权威快照收敛。**解决切换网络或刷新 UI 不会取消已启动任务的问题。前提是 turn / request ID、pending replay 和快照有明确owner；代价是客户端合流、历史边界、定时清理明显复杂。ACK 只证明相应层收到，不是全链交付证明。
3. **权限在执行运行时裁定，界面呈现并回路决策。**解决不同前端不能各自实现安全政策的问题。适合工具副作用集中在 CLI 的拓扑；代价是必须处理取消、过期、重连和重复响应，不能只在 Server 新建一份“已批准”布尔状态。
4. **Async Generator + 显式 State 适合可恢复的流式多轮。**解决压缩、fallback、工具结果回填后继续迭代的问题。前提是让各 attempt、消息与资源随 state 一致迁移；代价是控制流跨越很大的函数，修改一处 continue 前必须追查旧事件、executor 和清理逻辑。
5. **partial stream、UI、transcript、SQLite 是不同层。**解决展示性能与持久恢复不能用同一份对象兼顾的问题。前提是 projection 可以丢弃重建、权威历史可重新加载；代价是最终一致性、合流代际和 watcher 成本，不应复制一份“更快的索引真相”。
6. **Sidecar 复用统一 runtime 是打包复用与隔离的权衡。**解决桌面、CLI、IM 共享 Agent 和会话实现的问题。适合明确支持多入口的部署；代价是 env / argv / import 顺序成为隐式协议，单 Sidecar 故障域也可能很大，关键worker仍应隔离。
7. **先绑定健康探针，再启动慢索引。**解决宿主快速探活的问题。前提是分别定义 liveness 与 readiness、普通请求的等待语义；代价是移交流程和资源清理更复杂，不能将 `/health` 200 当作 Agent 全链路健康。

这些不是无条件最佳实践。`src/server/ws/handler.ts`、`sessionService.ts` 和 `src/query.ts` 的体量、兼容分支和功能开关本身就是上述架构的维护成本。新需求若能在小边界完成，不应顺手扩大这些核心文件。

## 六、再次定位与验证

- **查协议**：先读 `src/server/ws/events.ts`，再找 message 的生产者和消费者；不从 UI 类型反推 CLI policy。
- **查发送丢失 / 重复**：画清“注册输出回调 → spawn → SDK attach → send → replay → dedup”顺序，分别检查 UI 队列、CLI UUID、可选 resumable stream，不能只看一个重试计数。
- **查权限卡住**：追 `requestId` 的登记、快照、响应和清理，检查断线重连与 active-turn 是否仍一致。
- **查历史重复 / 消失**：看重连边界和 durable history 合流，再查 transcript 与索引；不要直接刷新整个 UI 丢掉新 turn。
- **查模型恢复**：确认错误类型是否可恢复及flag，验证 state 替换后旧 attempt 的流和工具副作用已失效。
- **改启动 / Sidecar**：记录子进程 env、argv、cwd、动态 import 顺序，以及每个分支的退出传播。不要访问真实用户配置做测试。
- **改生产源码**：遵循根目录及对应子目录 `AGENTS.md`，补同区域回归测试，最终运行 `bun run check:impact` 选择的检查。已有导航：`desktop/src/api/websocket.test.ts`、`src/server/ws/resumableStreams.test.ts`、`src/server/__tests__/e2e/full-flow.test.ts`、`src/query/promptTooLongRecovery.test.ts`。完整流程测试使用 mock CLI / 临时配置，而不是 live model。
- **读文档**：`docs/internals/agent-framework.md` 对 `query()` 的旧行号和总长、`docs/internals/desktop.md` 的 Adapter 列表已经发生漂移。文档适合导航；以当前源码和实际入口为准。
