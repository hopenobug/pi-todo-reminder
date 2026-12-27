# pi-todo-reminder

Pi 扩展：当一次 agent 运行**真正结束**、而 todo 列表里还有未完成任务时，自动注入一条提醒消息并触发后续一轮，让 agent 继续干活。

**这个扩展是为 `rpiv-todo` 写的**：它依赖 `rpiv-todo` 的 `todo` 工具产生任务数据，脱离 `rpiv-todo` 不工作。

解决的问题很具体：agent 经常在 todo 没做完时就收尾（"我先完成了前两步"），需要人再催一句。这个扩展在运行 settle 时替人补这一句。

## 行为

每次 `agent_settled` 时，按下面的顺序判定（`guard.ts:shouldRemind`）：

| 情况 | 结果 |
| --- | --- |
| 用户手动中止（`aborted`，如 Esc） | 完全静默，不触发 turn，签名重置 |
| 有停止请求（用户插话，或模型输出停止标记） | 静默一轮，基线对齐到当前签名 |
| 没有未完成任务（全部 completed / deleted） | 静默，签名重置 |
| 未完成任务的签名与上次提醒相同（无进展） | 完全静默，不显示说明消息 |
| 其它（首次 settle 或任务有变化） | 注入提醒 + `triggerTurn: true` |

提醒正文按 `进行中` / `待办` 分组列出任务（先做完手头的事），只附上必要的阻塞处理说明与停止标记的用法。

除"手动中止"、"全部完成"和"无进展"外，被抑制的提醒会以 `display: true` 的被动消息说明原因，但**永远不触发 turn**，且每个提醒周期最多一条；"无进展"的无限循环防护完全静默。

## 无限循环防护

核心是任务签名 `signatureOf`：未完成任务（`pending` + `in_progress`）的 `id:status` 集合，与顺序无关。

两次 settle 之间签名不变 ⇒ agent 没碰 todo ⇒ 不再提醒。只要完成一个任务或新增一个任务，签名就变，提醒自然重新武装。

## 周期 todo 使用提醒（运行中）

除了运行结束后的续跑提醒，扩展还在一次运行内部做周期提醒：

- 连续 10 轮没有使用 `todo` 工具且无运行中插话（空闲基线取 `max(lastTodoTurn, lastUserTurn)`，即两者中更近者，`currentTurn - 基线 >= 10`），且与上次周期提醒的间隔已满（首次 10 轮，之后每次注入增加 5 轮：15 → 20 → 25，上限 25 轮，`currentTurn - lastReminderTurn >= max(10, reminderInterval)`）时，在下一次发给模型的请求里临时追加一条提醒（`customType: pi-todo-reminder-periodic`，`display: false`）。提醒文案中的「连续 N 轮」始终是距上次 `todo` 调用的真实轮数（`currentTurn - lastTodoTurn`），不会因插话重置而失真。
- 退避（10 → 15 → 20 → 25 封顶）用于避免粗粒度长任务被反复唠叨；`todo` 调用（仍算使用）、运行中插话与新 run 都会把间隔重置回 10。
- 文案分流：有未完成任务时末尾提示「若你正在持续处理同一任务且计划未变，可忽略本提醒，无需为此调用 todo；若该任务还需很多轮，可将其拆成更小的 todo 项。」，避免粗粒度长任务陷入无意义 todo 调用；当前没有 todo 快照（从未创建）、任务为空或全部完成时，使用强提示要求多步骤任务**立即实际调用** `todo` 创建任务列表（「不要只在思考中计划而不实际调用工具」），不给「可忽略」的口子，避免模型一直忽略提醒又始终不建清单、导致 `agent_settled` 续跑提醒也永远无法激活。
- 有未完成任务时附上未完成任务列表（进行中优先，其次待办，按 id 排序，绝不列 completed/deleted）；无未完成任务时不列任务列表。
- 周期提醒只影响本次 LLM 请求，不写入会话记录、不在 UI 显示、不触发新 turn；注入失败时只输出警告，返回原消息列表。
- 节流时钟按 sessionKey 维护，每次 `agent_start`（新 run）都重置为 0，不跨 run 累计。`turn_start` 推进当前轮次（0-based `turnIndex` 转为从 1 开始计数，使未用 todo 时第 10 轮触发）。
- 运行中用户插话（`input` 事件的 `streamingBehavior` 为 `steer` 或 `followUp`）会把插话轮记入 `lastUserTurn` 并重置提醒时钟与退避间隔，给予 10 轮宽限，但不覆盖 `lastTodoTurn`；空闲提交的 prompt 由 `agent_start` 重置。
- 仅当模型当前可调用 `todo` 工具（活跃工具集包含 `todo`）时才注入，避免给没有该工具的会话制造噪音；无法判断工具集（如会话替换期间 `getActiveTools` 抛错）时按可注入处理（fail open）。
- **Plan mode 互操作**（`@narumitw/pi-plan-mode`）：plan mode 下 `todo` 仍在活跃工具集中但调用会被策略拒绝（不在 `defaultPlanTools` 白名单），提醒只会诱导出被拒调用。因此检测到 plan mode 激活时抑制提醒：主信号是插件每次模式切换持久化到会话的契约消息（`customType: plan-mode-transition`，`details.mode: plan/normal`，取最新一条）——从会话分支（`ctx.sessionManager.getBranch()`）读取，因此在不经过 LLM 请求的事件（`agent_settled` 等）里也可见；`context_with_system` 事件里同时用请求消息列表交叉校验（周期提醒也挂在这个事件上注入，见下）。兜底信号是被拒的 `todo` 调用（错误结果含 "Plan mode blocks tool"）也会按会话武装抑制。`normal` 契约或成功的 `todo` 调用解除抑制；被拒调用不计入空闲时钟（不是真实使用）。
- Plan mode 激活期间，`agent_settled` 的续跑提醒会**暂停**（不是重置）：不发提醒，但保留签名基线、`reminded` 与插话标志。因此退出 plan mode 后的第一次 settle 仍能按 plan 前的真实进展恢复提醒；`before_agent_start` 与 `agent_end` 在 plan mode 期间也不会消费/置位插话标志（避免 plan 入口的用户消息误杀恢复后的提醒）。
- 任何 `todo` 工具调用（无论成功失败）都会重置空闲时钟；成功的调用同时更新任务快照。Pi 对 `codemode` 等通过 `ctx.executeTool()` 发起的嵌套调用同样发出 `tool_execution_end`（`toolName: "todo"`，带 `details.tasks`，可选 `parentToolCallId`），因此直接调用与嵌套调用由同一处理器统一覆盖。
- 周期提醒状态与 `agent_settled` 续跑提醒的 `reminded` / `userInterrupted` / `lastSignature` 完全解耦。

## 停止机制

两个来源，语义相同，在下一次 settle 统一消费：

- **模型自判**：提醒正文要求模型在自己认为不该继续（用户已接管、用户要求停止、任务被外部阻塞）时，于回复最后一行原样输出 `<!-- todo-reminder:stop -->`。模型看得到全部上下文，因此它是主判官。
- **用户插话**：提醒链激活期间，用户手动发起运行（`before_agent_start`），或在提醒触发的那一轮里插入用户消息，都会让下一次 settle 静默。

两种方式都只静音一轮并对齐基线，之后的进展会重新触发提醒。

## 会话隔离

按 `ctx.sessionManager.getSessionId()` 为每个会话维护独立快照；子会话的 todo 调用只影响子会话自己的槽位，不会给前台会话发提醒。`session_shutdown` 时清理槽位。ctx 失效（会话替换期间 Pi 会让 ctx 代理抛错）时退化为 `""` 共享槽位，与 rpiv-todo 的默认行为一致。

## 依赖

- 宿主：`@earendil-works/pi-coding-agent`（peer dependency，由 Pi 提供）。
- 数据来源：`rpiv-todo` 的 `todo` 工具。通过公开持久化契约读取 `ToolResultMessage.details.tasks`（完整列表，含 deleted 墓碑）。

## 安装

从 GitHub 安装：

```bash
pi install git:github.com/hopenobug/pi-todo-reminder
```

或者把目录放到 Pi 的扩展目录下即可（例如 `~/.pi/agent/extensions/pi-todo-reminder`）。`package.json` 的 `pi.extensions` 已指向 `./index.ts`。

## 开发

```bash
npm install
npm test        # vitest run
```

## 文件结构

- 周期提醒注入挂在 `context_with_system`（而非 `context`）：它在所有 `context` 处理器之后运行，能避开按持久化条目重建消息的扩展（如 `billion-context-pi-lean`）把临时 custom 消息丢掉的冲突；返回时原样保留开头的 system 消息。
- `index.ts` — Pi 生命周期挂载：`tool_execution_end` 收集 todo 快照并重置周期时钟，`agent_start` / `turn_start` / `input` 维护运行中周期时钟，`context_with_system` 在请求时临时注入周期提醒，`before_agent_start` / `agent_end` 捕获停止信号，`agent_settled` 决策并注入续跑提醒。
- `guard.ts` — 纯决策与渲染逻辑（含 `shouldInjectPeriodicReminder` 与 `renderPeriodicReminderContent`），不 import Pi，因此无限循环防护与周期判定可以脱离 Pi 运行时单测。
- `guard.test.ts` — 覆盖签名、抑制分支、停止语义、提醒正文与周期提醒判定/文案。
- `index.test.ts` — 使用最小假 Pi 捕获扩展事件处理器，覆盖周期提醒注入、节流重置、steer/followUp 重置、嵌套 todo 及状态隔离。

## License

MIT
