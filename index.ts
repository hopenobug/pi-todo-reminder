/**
 * pi-todo-reminder — Pi extension.
 *
 * Tracks per-session todo snapshots from rpiv-todo's `todo` tool results
 * (public persistence contract: ToolResultMessage.details = TaskDetails,
 * details.tasks is the full task list incl. deleted tombstones). When an
 * agent run fully settles (agent_settled) with unfinished todos in THAT
 * session, injects a reminder custom message with triggerTurn so the agent
 * continues working.
 *
 * Infinite-loop guard: unchanged incomplete-set signature between settles
 * means the agent did no todo work — stay silent. Manual aborts (aborted:
 * true, e.g. Escape) never trigger a turn and stay fully silent. Every
 * OTHER suppression (stop request / no progress) emits a display-only note
 * with the reason (never triggers a turn), at most once per reminder
 * episode: any suppression resets the chain, and progress re-arms a
 * reminder naturally via the signature change. Abort (fully silent) and
 * all-done (natural completion) never emit a note.
 *
 * Session filtering: snapshots and reminder signatures are keyed by the
 * calling session id (ctx.sessionManager.getSessionId(), mirroring
 * rpiv-todo's sid()). A todo call from a child session only affects that
 * child's slot and can never trigger a reminder for the foreground session.
 * Slots are evicted on session_shutdown. A stale/throwing ctx (pi-core
 * invalidates ctx proxies during session replacement) resolves to "" — the
 * shared fallback slot, the same safe default rpiv-todo uses.
 *
 * Periodic in-run reminder: whenever a session has gone 10 turns without a
 * todo tool call or a streaming user interjection (whichever is more recent)
 * AND the reminder gap has elapsed since the last periodic reminder, a
 * temporary custom message is appended to the next LLM request (context
 * event) — even when no todo snapshot exists yet. The reminder gap starts at
 * 10 turns and backs off (adds 5 after each injection, capped at 25) so a
 * long-running coarse task is not reminded every 10 turns; todo usage,
 * streaming user interjections and a new run reset the gap to 10. Clocks
 * reset per run (agent_start); streaming user
 * interjections (input with steer/followUp) grant a grace window via
 * lastUserTurn WITHOUT falsifying the honest "turns since last todo call"
 * count (lastTodoTurn); nested todo calls through codemode also surface as
 * tool_execution_end events. Injection is skipped when the model's active
 * tool set lacks `todo` (best effort — getActiveTools reflects the session
 * the runtime is bound to; failures fail open so the main session keeps
 * getting reminders).
 *
 * Stop-judgment: the reminder itself instructs the model to emit the stop
 * marker (REMINDER_STOP_MARKER) when it judges auto-continuation should end
 * (user took over / asked to stop / task externally blocked). The model sees
 * everything in context, so it is the primary judge; the mechanical
 * user-message scan stays as a backstop. Both consume the same flag at the
 * next settle (silence + baseline align + chain reset).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	PERIODIC_REMINDER_TURNS,
	PERIODIC_TODO_TURNS,
	REMINDER_STOP_MARKER,
	nextReminderInterval,
	renderPeriodicReminderContent,
	renderReminderContent,
	shouldInjectPeriodicReminder,
	shouldRemind,
	type PeriodicState,
	type SuppressReason,
	type Task,
} from "./guard.ts";

const TODO_TOOL_NAME = "todo";
const CODEMODE_TOOL_NAME = "codemode";
const REMINDER_CUSTOM_TYPE = "pi-todo-reminder";
const PERIODIC_REMINDER_CUSTOM_TYPE = "pi-todo-reminder-periodic";

/** rpiv-todo's TaskDetails.tasks, read from the ToolResultMessage envelope. */
type TodoToolResult = { details?: { tasks?: Task[] } };

interface SessionSlot {
	tasks: Task[];
	lastSignature: string | undefined;
	/** Reminder chain active (we sent the most recent reminder). */
	reminded: boolean;
	/** Chain-stop requested (user interjection or the model's stop marker); consumed at the next settle. */
	userInterrupted: boolean;
}

/** Human-readable reason for a suppressed reminder (shown in the passive note). */
const SUPPRESS_REASON_TEXT: Record<SuppressReason, string> = {
	aborted: "检测到手动中止，本次不自动续跑。",
	stopped: "检测到停止请求（用户插话或模型判定不应继续），已停止自动续跑。",
	no_progress: "todo 列表自上次提醒后无变化（任务无进展），本次不重复提醒。",
	all_done: "所有任务已完成，自动续跑结束。",
};

/** Best-effort session key: stale/throwing ctx proxies resolve to "". */
function sessionKey(ctx: ExtensionContext): string {
	try {
		return ctx.sessionManager.getSessionId() ?? "";
	} catch {
		return "";
	}
}

export default function (pi: ExtensionAPI) {
	const slots = new Map<string, SessionSlot>();
	/** Periodic in-run reminder clocks, independent of whether any todo snapshot exists. */
	const periodicStates = new Map<string, PeriodicState>();

	const todoToolAvailable = (): boolean => {
		try {
			return pi.getActiveTools().includes(TODO_TOOL_NAME);
		} catch {
			return true; // fail open: keep reminding the foreground main session
		}
	};

	const createPeriodicState = (): PeriodicState => ({
		currentTurn: 0,
		lastTodoTurn: 0,
		lastUserTurn: 0,
		lastReminderTurn: 0,
		reminderInterval: PERIODIC_REMINDER_TURNS,
	});

	const getPeriodicState = (key: string): PeriodicState => {
		let state = periodicStates.get(key);
		if (!state) {
			state = createPeriodicState();
			periodicStates.set(key, state);
		}
		return state;
	};

	pi.on("agent_start", (_event, ctx) => {
		periodicStates.set(sessionKey(ctx), createPeriodicState());
	});

	// Pi's turnIndex is 0-based; keep currentTurn 1-based so the reset value 0
	// means "before any turn" and the 10th turn satisfies the 10-turn threshold.
	pi.on("turn_start", (event, ctx) => {
		const state = getPeriodicState(sessionKey(ctx));
		state.currentTurn = event.turnIndex + 1;
	});

	// User interjection during a streaming run (steer / followUp) grants a fresh
	// 10-turn grace period from the current turn and resets the reminder
	// backoff. Only lastUserTurn (the grace baseline) and the reminder clocks
	// are reset — lastTodoTurn keeps the honest "turns since last todo call"
	// count for the reminder text. Idle prompts have no streamingBehavior and
	// are covered by the agent_start reset instead.
	pi.on("input", (event, ctx) => {
		if (event.streamingBehavior !== "steer" && event.streamingBehavior !== "followUp") return;
		const state = getPeriodicState(sessionKey(ctx));
		state.lastUserTurn = state.currentTurn;
		state.lastReminderTurn = state.currentTurn;
		state.reminderInterval = PERIODIC_REMINDER_TURNS;
	});

	// Pi emits tool_execution_end for nested calls made through ctx.executeTool()
	// (e.g. codemode) with the same toolName/result shape, so both direct and
	// nested todo calls are covered without filtering on parentToolCallId.
	// Any todo call (even a failed one) counts as todo usage for the idle clock
	// and resets the reminder backoff to its base interval.
	pi.on("tool_execution_end", (event, ctx) => {
		if (event.toolName !== TODO_TOOL_NAME) return;
		const key = sessionKey(ctx);
		const periodic = getPeriodicState(key);
		periodic.lastTodoTurn = periodic.currentTurn;
		periodic.reminderInterval = PERIODIC_REMINDER_TURNS;
		if (event.isError) return;
		const tasks = (event.result as TodoToolResult | undefined)?.details?.tasks;
		if (!Array.isArray(tasks)) return;
		const slot: SessionSlot = slots.get(key) ?? { tasks, lastSignature: undefined, reminded: false, userInterrupted: false };
		slot.tasks = tasks;
		slots.set(key, slot);
	});

	// Request-time periodic reminder: appended only to this LLM request, never
	// persisted and never triggers a turn. Works even without a todo snapshot.
	// Skipped when the model cannot call `todo` at all, so sessions without the
	// tool get no noise; on failure fails open (remind, main-session default).
	pi.on("context", (event, ctx) => {
		try {
			const key = sessionKey(ctx);
			const state = periodicStates.get(key);
			if (!state || !shouldInjectPeriodicReminder(state, PERIODIC_TODO_TURNS, PERIODIC_REMINDER_TURNS)) return;
			if (!todoToolAvailable()) return;
			const content = renderPeriodicReminderContent(slots.get(key)?.tasks, state.currentTurn - state.lastTodoTurn);
			const reminderMessage = {
				role: "custom" as const,
				customType: PERIODIC_REMINDER_CUSTOM_TYPE,
				content,
				display: false,
				timestamp: Date.now(),
			};
			state.lastReminderTurn = state.currentTurn;
			state.reminderInterval = nextReminderInterval(state.reminderInterval);
			return { messages: [...event.messages, reminderMessage] };
		} catch (error) {
			console.warn(
				`[pi-todo-reminder] failed to inject periodic reminder: ${error instanceof Error ? error.message : String(error)}`,
			);
			return { messages: event.messages };
		}
	});

	// User manually starts a run while our reminder chain is active → that
	// interjection overrides the chain. Only fires when reminded, so the
	// user's initial task prompt never counts as an interruption.
	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType !== "user") return;
		const key = sessionKey(ctx);
		const slot = slots.get(key);
		if (slot?.reminded) slot.userInterrupted = true;
	});

	// A user message queued into a reminder-triggered run (typed while the
	// run was executing) never fires before_agent_start; it surfaces as a
	// role:"user" message in the run's messages instead. The model's own
	// stop marker in that run's assistant replies means it judged the chain
	// should end — same settle semantics, consumed together.
	pi.on("agent_end", (event, ctx) => {
		const key = sessionKey(ctx);
		const slot = slots.get(key);
		if (!slot?.reminded) return;
		const modelSaidStop = event.messages.some(
			(m) =>
				m.role === "assistant" &&
				Array.isArray((m as { content?: Array<{ type?: string; text?: string }> }).content) &&
				(m as { content: Array<{ type?: string; text?: string }> }).content.some(
					(b) => b.type === "text" && typeof b.text === "string" && b.text.includes(REMINDER_STOP_MARKER),
				),
		);
		if (modelSaidStop || event.messages.some((m) => m.role === "user")) {
			slot.userInterrupted = true;
		}
	});

	pi.on("agent_settled", (event, ctx) => {
		const key = sessionKey(ctx);
		const slot = slots.get(key);
		// No todo activity in this session — nothing to remind about.
		if (!slot) return;
		const wasReminded = slot.reminded;
		const interrupted = slot.userInterrupted;
		slot.userInterrupted = false;
		const verdict = shouldRemind(slot.tasks, slot.lastSignature, event.aborted, interrupted);
		if (!verdict.remind) {
			slot.lastSignature = verdict.nextSignature;
			// Any suppression ends the reminder episode: progress changes the
			// signature and re-arms a reminder naturally, so nothing is lost.
			slot.reminded = false;
			// Passive reason note (display-only, never triggers a turn) — only
			// when a chain was actually active. Never on abort (manual stop must
			// stay fully silent) nor on all_done (natural completion needs no
			// closure note).
			const reason = verdict.reason;
			if (wasReminded && reason && reason !== "aborted" && reason !== "all_done") {
				try {
					pi.sendMessage({
						customType: REMINDER_CUSTOM_TYPE,
						content: `[自动提醒] ${SUPPRESS_REASON_TEXT[reason]}`,
						display: true,
						details: { sessionKey: key, reason, signature: verdict.nextSignature, tasks: slot.tasks },
					});
				} catch (error) {
					console.warn(`[pi-todo-reminder] failed to send suppress note: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			return;
		}
		const content = renderReminderContent(slot.tasks, pi.getActiveTools().includes(CODEMODE_TOOL_NAME));
		try {
			// ExtensionAPI.sendMessage is fire-and-forget (void); triggerTurn
			// starts the follow-up run while idle. Record the signature before
			// returning so the run this spawns settles against it.
			pi.sendMessage(
				{
					customType: REMINDER_CUSTOM_TYPE,
					content,
					display: true,
					details: { sessionKey: key, signature: verdict.nextSignature, tasks: slot.tasks },
				},
				{ triggerTurn: true },
			);
			slot.lastSignature = verdict.nextSignature;
			slot.reminded = true;
		} catch (error) {
			// A failed reminder must not break Pi's lifecycle; signature stays
			// unchanged so the next settle retries the reminder.
			console.warn(`[pi-todo-reminder] failed to send reminder: ${error instanceof Error ? error.message : String(error)}`);
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const key = sessionKey(ctx);
		slots.delete(key);
		periodicStates.delete(key);
	});
}
