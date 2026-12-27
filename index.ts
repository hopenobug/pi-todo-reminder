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
 * Plan mode interop (@narumitw/pi-plan-mode): plan mode keeps `todo` active
 * but rejects calls by policy, so reminders are suppressed while a session is
 * plan-active. Primary signal: the plugin's persisted "plan-mode-transition"
 * contract (details.mode) — read from the session branch so it is visible
 * outside an LLM request, and from request messages as a request-time view;
 * fallback: todo calls rejected with "Plan mode blocks tool" arm per-session
 * suppression (cleared by a "normal" contract or a successful todo call).
 * Rejected calls do not count as todo usage. Suppression PAUSES the settle
 * reminder chain (signature baseline, armed flag and interjection flag are
 * preserved) instead of ending it, so the first settle after plan mode ends
 * can still remind about the real progress made before it.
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
	isPlanModeRejection,
	nextReminderInterval,
	planContractMode,
	planContractModeFromEntries,
	renderPeriodicReminderContent,
	renderReminderContent,
	shouldInjectPeriodicReminder,
	shouldRemind,
	type PeriodicState,
	type PlanContractMode,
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

/** Human-readable reason for a suppressed reminder (shown in the passive note; no_progress stays silent). */
const SUPPRESS_REASON_TEXT: Partial<Record<SuppressReason, string>> = {
	aborted: "检测到手动中止，本次不自动续跑。",
	stopped: "检测到停止请求（用户插话或模型判定不应继续），已停止自动续跑。",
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

	/**
	 * In-memory plan-mode suppression fallback, used when no persisted
	 * contract is observable (sessions predating the contract, or a ctx that
	 * cannot read the branch): armed by blocked-call feedback or a "plan"
	 * contract in a request; disarmed by a "normal" contract or a successful
	 * todo call.
	 */
	const planModeSessions = new Set<string>();

	/**
	 * Plan mode state read from the persisted contract in the session branch.
	 * The plugin publishes a contract on every transition (as a
	 * custom_message entry), so the newest contract on the branch is the
	 * current mode. Unlike the request messages this is readable outside an
	 * LLM request — needed by `before_agent_start` / `agent_end` /
	 * `agent_settled`, which carry no message list.
	 */
	const planModeFromSession = (ctx: ExtensionContext): PlanContractMode | undefined => {
		try {
			const entries = ctx.sessionManager.getBranch();
			return planContractModeFromEntries(entries);
		} catch {
			return undefined; // stale ctx during session replacement
		}
	};

	/**
	 * Whether plan mode is active for this session. The persisted contract is
	 * authoritative (it survives compaction and mode switches that happen
	 * without a request in between); the in-memory set is the fallback for
	 * sessions where no contract is observable. The `context` handler instead
	 * prefers the request's own contract when present — see there.
	 */
	const planModeActive = (key: string, ctx: ExtensionContext): boolean => {
		const fromSession = planModeFromSession(ctx);
		if (fromSession) return fromSession === "plan";
		return planModeSessions.has(key);
	};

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
	// A plan-mode policy rejection is feedback that todo is unusable, not
	// usage: it arms suppression and does not touch the clocks or snapshot.
	pi.on("tool_execution_end", (event, ctx) => {
		if (event.toolName !== TODO_TOOL_NAME) return;
		const key = sessionKey(ctx);
		const periodic = getPeriodicState(key);
		if (event.isError && isPlanModeRejection(event.result)) {
			planModeSessions.add(key);
			return;
		}
		planModeSessions.delete(key);
		// Any other todo call (even a failed one) counts as todo usage for the idle clock
		// and resets the reminder backoff to its base interval.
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
	// Registered on `context_with_system` (which runs after every `context`
	// handler) so context-rebuilding extensions such as
	// billion-context-pi-lean — whose `context` handler rebuilds messages from
	// persisted session entries and drops transient custom messages — cannot
	// strip the reminder before it reaches the provider. The full transcript
	// (leading system message included) is returned unchanged apart from the
	// appended reminder. Skipped when the model cannot call `todo` at all, so
	// sessions without the tool get no noise; on failure fails open (remind,
	// main-session default).
	pi.on("context_with_system", (event, ctx) => {
		try {
			const key = sessionKey(ctx);
			const state = periodicStates.get(key);
			// Track plan mode transitions on every request, even when no injection
			// is due, so suppression is current when a reminder finally fires.
			const contractMode = planContractMode(event.messages);
			if (contractMode === "plan") planModeSessions.add(key);
			else if (contractMode === "normal") planModeSessions.delete(key);
			if (!state || !shouldInjectPeriodicReminder(state, PERIODIC_TODO_TURNS, PERIODIC_REMINDER_TURNS)) return;
			// When the request itself carries a contract, it is the freshest view for
			// THIS request: on older Pi runtimes (<0.87) the plan-mode plugin shares
			// the `context` phase and restores its in-memory mode into the request
			// messages, which can be newer than the persisted branch. The branch
			// stays authoritative for events without a message list.
			const planActive = contractMode !== undefined ? contractMode === "plan" : planModeActive(key, ctx);
			if (!todoToolAvailable() || planActive) return;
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
		// Plan mode pauses the reminder chain: the mode entry itself is sent as
		// a user message and must not consume the interjection flag.
		if (planModeActive(key, ctx)) return;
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
		// While plan mode is active the reminder chain is paused, not ended:
		// the interjection flag must survive, so the reminder can resume once
		// plan mode ends. (Plan mode entries carry a user message, which would
		// otherwise consume the flag and silence the resumed reminder.)
		if (planModeActive(key, ctx)) return;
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
		// Plan mode rejects todo calls by policy, so a settle reminder would
		// only provoke a blocked call. Pause the chain instead of ending it:
		// the signature baseline, the armed flag and the interjection flag are
		// all left untouched, so the first settle after plan mode ends can
		// still remind about the real progress made before it.
		if (planModeActive(key, ctx)) return;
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
			// stay fully silent), all_done (natural completion needs no closure
			// note), or no_progress (the infinite-loop guard must stay silent).
			const reason = verdict.reason;
			const reasonText = SUPPRESS_REASON_TEXT[reason];
			if (wasReminded && reasonText) {
				try {
					pi.sendMessage({
						customType: REMINDER_CUSTOM_TYPE,
						content: `[自动提醒] ${reasonText}`,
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
		planModeSessions.delete(key);
	});
}
