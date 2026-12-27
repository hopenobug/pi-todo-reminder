/**
 * Pure decision + rendering logic for pi-todo-reminder.
 *
 * Kept free of Pi imports so the infinite-loop guard (the high-risk part of
 * this extension) is unit-testable without a Pi runtime.
 */

/** Minimal structural mirror of rpiv-todo's Task (tool/types.ts:39). */
export interface Task {
	id: number;
	subject: string;
	status: TaskStatus;
}

export type TaskStatus = "pending" | "in_progress" | "completed" | "deleted";

/** Tasks still requiring work: pending + in_progress. Tombstones and completed are excluded. */
export function incompleteTasks(tasks: readonly Task[]): Task[] {
	return tasks.filter((t) => t.status === "pending" || t.status === "in_progress");
}

/**
 * Signature of the incomplete-task set: `id:status` pairs, order-independent.
 * Unchanged signature across two settled runs means the agent did no todo
 * work in between — the core infinite-loop guard.
 */
export function signatureOf(tasks: readonly Task[]): string {
	return incompleteTasks(tasks)
		.map((t) => `${t.id}:${t.status}`)
		.sort()
		.join(",");
}

/**
 * Stop-marker the model can emit to veto auto-continuation. Matched as a loose
 * substring (survives code fences / surrounding whitespace variations).
 */
export const REMINDER_STOP_MARKER = "todo-reminder:stop";

/** Why a settle chose not to remind (set when remind=false). */
export type SuppressReason = "aborted" | "stopped" | "no_progress" | "all_done";

/** Periodic in-run reminder thresholds: consecutive turns without todo / since last periodic reminder. */
export const PERIODIC_TODO_TURNS = 10;
export const PERIODIC_REMINDER_TURNS = 10;
/** Backoff ceiling for the gap between periodic reminders (10 → 15 → 20 → 25 …). */
export const PERIODIC_REMINDER_MAX_TURNS = 25;
/** Extra turns added to the reminder gap after each injection (capped at PERIODIC_REMINDER_MAX_TURNS). */
const PERIODIC_REMINDER_STEP_TURNS = 5;

/**
 * Plan mode interop (@narumitw/pi-plan-mode): that plugin keeps `todo` in the
 * active tool set but rejects calls by policy, so a periodic reminder would
 * just provoke a blocked call. It publishes a persisted contract message on
 * every mode transition, identified by this public customType.
 */
export const PLAN_MODE_CONTRACT_TYPE = "plan-mode-transition";

/** Mode carried by the newest plan-mode contract message in the transcript, if any. */
export type PlanContractMode = "plan" | "normal";

export interface MessageLike {
	customType?: unknown;
	content?: unknown;
	details?: { mode?: unknown } | undefined;
}

/** Contract markers used by the plan-mode plugin (v1 contract). */
const NORMAL_CONTRACT_MARKER = "[PI PLAN MODE CONTRACT v1: NORMAL]";

/**
 * Mode of a plan-mode contract candidate. The plugin identifies contracts by
 * their content marker; `details.mode` carries the same information in
 * structured form. Unrecognized shapes are treated as "normal" (fail open —
 * a reminder is better than silence).
 */
function planModeOfContract(candidate: MessageLike): PlanContractMode {
	const mode = candidate.details?.mode;
	if (mode === "plan" || mode === "normal") return mode;
	const content = typeof candidate.content === "string" ? candidate.content : "";
	// A NORMAL marker anywhere wins: legacy normal contracts (prefixed or
	// wrapped) must fail open to "normal", never be mistaken for plan mode.
	if (content.includes(NORMAL_CONTRACT_MARKER)) return "normal";
	// Older plan contract builds only differed in the prompt body; the
	// generic marker still identifies them as plan contracts.
	if (content.includes("PLAN MODE CONTRACT")) return "plan";
	return "normal";
}

/**
 * Read the newest plan-mode contract from a request's message list (last
 * transition wins). Returns undefined when no contract message is visible
 * (plugin absent, or compacted away and not yet restored).
 */
export function planContractMode(messages: readonly unknown[]): PlanContractMode | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i] as MessageLike | null;
		if (message?.customType === PLAN_MODE_CONTRACT_TYPE) {
			return planModeOfContract(message);
		}
	}
	return undefined;
}

/**
 * Read the newest plan-mode contract from persisted session entries (the
 * plugin publishes contracts with `sendMessage(..., { triggerTurn: false })`,
 * which persists them as custom_message entries). Unlike the request-message
 * view this is readable outside an LLM request — e.g. in `agent_settled` —
 * so mode transitions are observed even when no request followed them.
 */
export function planContractModeFromEntries(entries: readonly unknown[]): PlanContractMode | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as (MessageLike & { type?: unknown }) | null;
		if (entry?.type === "custom_message" && entry.customType === PLAN_MODE_CONTRACT_TYPE) {
			return planModeOfContract(entry);
		}
	}
	return undefined;
}

/** Reason prefix the plan-mode plugin uses for every policy rejection. */
const PLAN_MODE_BLOCK_PREFIX = "Plan mode blocks tool";

/**
 * True when a tool error result is a plan-mode policy rejection (fallback
 * signal for sessions where the contract message is not observable). Tolerates
 * both string content and text-block arrays, matching Pi's error results
 * (createErrorToolResult wraps the reason in a text block).
 */
export function isPlanModeRejection(result: unknown): boolean {
	const content = (result as { content?: unknown } | null | undefined)?.content;
	if (typeof content === "string") return content.includes(PLAN_MODE_BLOCK_PREFIX);
	if (!Array.isArray(content)) return false;
	return content.some(
		(block) =>
			typeof block === "object" &&
			block !== null &&
			(block as { type?: unknown }).type === "text" &&
			typeof (block as { text?: unknown }).text === "string" &&
			((block as { text: string }).text as string).includes(PLAN_MODE_BLOCK_PREFIX),
	);
}

/** Per-session periodic reminder clock. All values are turn counts (0 = before any turn in this run). */
export interface PeriodicState {
	currentTurn: number;
	/** Turn of the last `todo` tool call (any result) — the honest count for the message. */
	lastTodoTurn: number;
	/** Turn of the last streaming user interjection (steer/followUp) — grants a grace window without falsifying the todo count. */
	lastUserTurn: number;
	lastReminderTurn: number;
	/**
	 * Required gap since `lastReminderTurn` before the next periodic reminder.
	 * Starts at PERIODIC_REMINDER_TURNS, grows by 5 after each injection up to
	 * PERIODIC_REMINDER_MAX_TURNS, and is reset by todo usage, streaming
	 * interjection and each new run.
	 */
	reminderInterval: number;
}

/** Next reminder gap after an injection: 10 → 15 → 20 → 25 → 25 … (capped). */
export function nextReminderInterval(current: number): number {
	return Math.min(
		Math.max(current, PERIODIC_REMINDER_TURNS) + PERIODIC_REMINDER_STEP_TURNS,
		PERIODIC_REMINDER_MAX_TURNS,
	);
}

/**
 * Periodic in-run reminder decision (pure): inject only when the model has
 * gone the threshold number of turns without a `todo` call OR a streaming
 * user interjection (whichever is more recent), AND the current reminder
 * gap (at least minTurnsSinceReminder, widened by the state's backoff
 * interval) has elapsed since the last periodic reminder. Both conditions
 * are independent, so resetting either clock delays the next reminder.
 */
export function shouldInjectPeriodicReminder(
	state: PeriodicState,
	minTurnsSinceTodo = PERIODIC_TODO_TURNS,
	minTurnsSinceReminder = PERIODIC_REMINDER_TURNS,
): boolean {
	const idleSince = Math.max(state.lastTodoTurn, state.lastUserTurn);
	const reminderGap = Math.max(minTurnsSinceReminder, state.reminderInterval);
	return (
		state.currentTurn - idleSince >= minTurnsSinceTodo &&
		state.currentTurn - state.lastReminderTurn >= reminderGap
	);
}

export interface RemindVerdict {
	remind: boolean;
	/** Signature to store as "last reminded". `undefined` resets the guard. */
	nextSignature: string | undefined;
	/** Suppression reason; `undefined` when remind=true. */
	reason: SuppressReason | undefined;
}

/**
 * Full settle-time decision (pure): an all-completed list is natural
 * completion (resets the baseline) and is checked FIRST — finishing the list
 * beats any abort/stop signal. Then abort short-circuits, a stop request
 * (user interjection OR the model's own stop marker) silences this settle
 * while aligning the baseline (chain reset), unchanged signature silences,
 * everything else reminds.
 */
export function shouldRemind(
	tasks: readonly Task[],
	lastSignature: string | undefined,
	aborted: boolean,
	stopRequested = false,
): RemindVerdict {
	if (incompleteTasks(tasks).length === 0) return { remind: false, nextSignature: undefined, reason: "all_done" };
	if (aborted) return { remind: false, nextSignature: undefined, reason: "aborted" };
	const sig = signatureOf(tasks);
	if (stopRequested) return { remind: false, nextSignature: sig, reason: "stopped" };
	if (sig === lastSignature) return { remind: false, nextSignature: sig, reason: "no_progress" };
	return { remind: true, nextSignature: sig, reason: undefined };
}

/** Render one task line: `- #2 写测试` (group header carries the status). */
function formatTaskLine(t: Task): string {
	return `- #${t.id} ${t.subject}`;
}

/** Render already-filtered unfinished tasks grouped in_progress first, then pending, each sorted by id. */
function renderIncompleteTaskSection(incomplete: readonly Task[]): string[] {
	const inProgress = incomplete.filter((t) => t.status === "in_progress").sort((a, b) => a.id - b.id);
	const pending = incomplete.filter((t) => t.status === "pending").sort((a, b) => a.id - b.id);
	const taskSection: string[] = [];
	if (inProgress.length > 0) {
		taskSection.push("进行中：", ...inProgress.map(formatTaskLine));
	}
	if (pending.length > 0) {
		taskSection.push("待办：", ...pending.map(formatTaskLine));
	}
	return taskSection;
}

/**
 * Softening appended to periodic reminders when unfinished tasks exist: makes
 * ignoring the reminder acceptable for a long-running task and suggests
 * splitting coarse tasks instead of making no-op todo calls.
 */
const PERIODIC_LONG_TASK_HINT =
	"若你正在持续处理同一任务且计划未变，可忽略本提醒，无需为此调用 todo；若该任务还需很多轮，可将其拆成更小的 todo 项。";

/**
 * Periodic in-run reminder body. With unfinished tasks it lists them
 * (in_progress first, then pending) and allows ignoring the reminder for a
 * long-running task whose plan has not changed; without any unfinished task
 * (no list, empty list, or all done) it firmly asks for an actual todo call
 * for multi-step work, with no ignore escape hatch so the agent cannot skip
 * creating a task list indefinitely. Completed/deleted tasks are never listed.
 */
export function renderPeriodicReminderContent(tasks: readonly Task[] | undefined, turnsSinceTodo: number): string {
	const all = tasks ?? [];
	const incomplete = incompleteTasks(all);
	if (incomplete.length > 0) {
		return [
			`[自动提醒] 你已经连续 ${turnsSinceTodo} 轮没有使用 todo 工具更新任务列表了。如果任务有进展或计划有变化，请用 todo 工具更新任务状态。`,
			PERIODIC_LONG_TASK_HINT,
			"当前未完成任务：",
			...renderIncompleteTaskSection(incomplete),
		].join("\n");
	}
	return `[自动提醒] 你已经连续 ${turnsSinceTodo} 轮没有使用 todo 工具了。如果当前任务包含多个步骤，请立即调用 todo 工具创建任务列表并跟踪进度，后续每有进展就更新任务状态；不要只在思考中计划而不实际调用工具。`;
}

/**
 * Reminder message body. in_progress first (the agent should finish what it
 * started), then pending, each group by id. `renderReminderContent` is only
 * called when `shouldRemind` returned remind=true, i.e. the list is non-empty.
 */
export function renderReminderContent(tasks: readonly Task[], includeCodemodeHint = false): string {
	const taskSection = renderIncompleteTaskSection(incompleteTasks(tasks));
	const requirements: string[] = [];
	if (includeCodemodeHint) {
		requirements.push("能用 codemode 批量完成的步骤，优先用 codemode 一次完成，而不是逐个调用工具。");
	}
	requirements.push("如果某个任务被外部阻塞，用 todo 工具更新它的状态并简述原因，然后继续处理其它任务。");
	const numbered = requirements.map((r, i) => `${i + 1}. ${r}`);
	numbered.push(
		`${numbered.length + 1}. 只有当整个任务列表无法再推进（所有任务都被外部阻塞）、或你判断用户已接管或要求停止时，才在回复最后一行输出 ` +
			`\`<!-- ${REMINDER_STOP_MARKER} -->\`，系统将停止提醒；除该机制外，不要在任何地方提及或复述该标记。`,
	);
	return [
		"[自动提醒] 本次运行已结束，但 todo 列表仍有未完成任务，请继续执行：",
		"",
		...taskSection,
		"",
		"要求：",
		...numbered,
	].join("\n");
}
