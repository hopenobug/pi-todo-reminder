import { describe, expect, it, vi } from "vitest";
import extension from "./index.ts";

type Handler = (event: any, ctx: any) => any;

const ctx = { sessionManager: { getSessionId: () => "session-1", getBranch: () => [] as unknown[] } };

function setup(options: { activeTools?: string[] | (() => string[]); branch?: unknown[] } = {}) {
	const testCtx = {
		sessionManager: { getSessionId: ctx.sessionManager.getSessionId, getBranch: () => options.branch ?? [] },
	};
	const handlers = new Map<string, Handler[]>();
	const pi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		sendMessage: vi.fn(),
		getActiveTools: () => (typeof options.activeTools === "function" ? options.activeTools() : (options.activeTools ?? ["todo"])),
	};
	extension(pi as any);
	const emit = (event: string, payload: any = {}) => {
		const results: any[] = [];
		for (const handler of handlers.get(event) ?? []) {
			results.push(handler(payload, testCtx));
		}
		return results[0];
	};
	const turns = (from: number, count: number) => {
		for (let i = 0; i < count; i++) emit("turn_start", { turnIndex: from + i, timestamp: 0 });
	};
	return { handlers, pi, emit, turns };
}

describe("periodic reminder extension wiring", () => {
	it("injects a temporary custom reminder on the 10th todo-free turn and backs repeats off (10 → 15 → 20 → 25 capped)", () => {
		const { emit, turns, pi } = setup();
		emit("agent_start");
		turns(0, 9);
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();

		emit("turn_start", { turnIndex: 9, timestamp: 0 });
		const result = emit("context_with_system", {
			messages: [
				{ role: "system", content: "sys" },
				{ role: "user", content: "hi" },
			],
		});
		expect(result.messages).toHaveLength(3);
		expect(result.messages[0]).toMatchObject({ role: "system", content: "sys" });
		const injected = result.messages[2];
		expect(injected).toMatchObject({
			role: "custom",
			customType: "pi-todo-reminder-periodic",
			display: false,
		});
		expect(injected.content).toContain("你已经连续 10 轮没有使用 todo 工具了");
		expect(typeof injected.timestamp).toBe("number");
		expect(pi.sendMessage).not.toHaveBeenCalled();

		// Same turn: no duplicate.
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();

		// Next reminder only after 15 more turns (turn 25), then 20 (turn 45), then 25 (turn 70).
		turns(10, 14);
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();
		emit("turn_start", { turnIndex: 24, timestamp: 0 });
		const second = emit("context_with_system", { messages: [] });
		expect(second.messages[0].content).toContain("你已经连续 25 轮没有使用 todo 工具了");

		turns(25, 19);
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();
		emit("turn_start", { turnIndex: 44, timestamp: 0 });
		expect(emit("context_with_system", { messages: [] })).toBeDefined();

		turns(45, 24);
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();
		emit("turn_start", { turnIndex: 69, timestamp: 0 });
		expect(emit("context_with_system", { messages: [] })).toBeDefined();

		// The gap is capped at 25: the next reminders land at 95, 120, …
		turns(70, 24);
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();
		emit("turn_start", { turnIndex: 94, timestamp: 0 });
		expect(emit("context_with_system", { messages: [] })).toBeDefined();
	});

	it("resets the reminder backoff to 10 turns after a todo call or a streaming interjection", () => {
		for (const kind of ["todo", "steer"] as const) {
			const { emit, turns } = setup();
			emit("agent_start");
			turns(0, 10);
			expect(emit("context_with_system", { messages: [] })).toBeDefined(); // first reminder at turn 10, backoff now 20

			turns(10, 5); // currentTurn = 15
			if (kind === "todo") {
				emit("tool_execution_end", { toolName: "todo", isError: false, result: { details: { tasks: [] } } });
			} else {
				emit("input", { text: "change of plan", source: "interactive", streamingBehavior: "steer" });
			}

			turns(15, 9); // currentTurn = 24: still within the reset 10-turn gap
			expect(emit("context_with_system", { messages: [] })).toBeUndefined();
			emit("turn_start", { turnIndex: 24, timestamp: 0 });
			expect(emit("context_with_system", { messages: [] })).toBeDefined();
		}
	});

	it("includes unfinished tasks from a nested codemode todo call and resets the idle clock", () => {
		const { emit, turns } = setup();
		emit("agent_start");
		turns(0, 5); // currentTurn = 5
		emit("tool_execution_end", {
			toolName: "todo",
			toolCallId: "parent/1",
			parentToolCallId: "parent",
			isError: false,
			result: { details: { tasks: [{ id: 2, subject: "写测试", status: "in_progress" }, { id: 1, subject: "完成", status: "completed" }] } },
		});

		// At turn 14 (9 turns after the todo call) still silent.
		emit("turn_start", { turnIndex: 13, timestamp: 0 });
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();

		// At turn 15 (10 turns after) injects with the unfinished task list.
		emit("turn_start", { turnIndex: 14, timestamp: 0 });
		const result = emit("context_with_system", { messages: [] });
		expect(result.messages[0].content).toContain("进行中：");
		expect(result.messages[0].content).toContain("- #2 写测试");
		expect(result.messages[0].content).not.toContain("#1");
	});

	it("grants a 10-turn grace window on steer and followUp input, but not on idle input", () => {
		for (const streamingBehavior of ["steer", "followUp"] as const) {
			const { emit, turns } = setup();
			emit("agent_start");
			turns(0, 5); // currentTurn = 5
			emit("input", { text: "change of plan", source: "interactive", streamingBehavior });
			turns(5, 9); // currentTurn = 14: only 9 turns since interjection
			expect(emit("context_with_system", { messages: [] })).toBeUndefined();
			emit("turn_start", { turnIndex: 14, timestamp: 0 }); // currentTurn = 15
			expect(emit("context_with_system", { messages: [] })).toBeDefined();
		}

		const { emit, turns } = setup();
		emit("agent_start");
		turns(0, 5);
		emit("input", { text: "idle prompt", source: "interactive" });
		turns(5, 4); // currentTurn = 9
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();
		emit("turn_start", { turnIndex: 9, timestamp: 0 });
		expect(emit("context_with_system", { messages: [] })).toBeDefined();
	});

	it("resets clocks on agent_start for each new run", () => {
		const { emit, turns } = setup();
		emit("agent_start");
		turns(0, 10);
		expect(emit("context_with_system", { messages: [] })).toBeDefined();

		emit("agent_start");
		turns(0, 9);
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();
		emit("turn_start", { turnIndex: 9, timestamp: 0 });
		expect(emit("context_with_system", { messages: [] })).toBeDefined();
	});

	it("failed todo calls reset the idle clock without replacing the snapshot", () => {
		const { emit, turns } = setup();
		emit("agent_start");
		emit("tool_execution_end", {
			toolName: "todo",
			isError: false,
			result: { details: { tasks: [{ id: 1, subject: "待办", status: "pending" }] } },
		});
		turns(0, 5); // currentTurn = 5
		emit("tool_execution_end", { toolName: "todo", isError: true, result: { details: { tasks: [] } } });
		turns(5, 9); // currentTurn = 14
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();
		emit("turn_start", { turnIndex: 14, timestamp: 0 });
		const result = emit("context_with_system", { messages: [] });
		expect(result.messages[0].content).toContain("- #1 待办");
	});

	it("keeps the honest turns-since-todo count after an interjection", () => {
		// Todo used at turn 3, user steers at turn 5: the grace baseline is the
		// interjection (max of the two clocks), but the message still reports the
		// true count since the last todo call (15 - 3 = 12), not since the steer.
		const { emit, turns } = setup();
		emit("agent_start");
		turns(0, 3); // currentTurn = 3
		emit("tool_execution_end", { toolName: "todo", isError: false, result: { details: { tasks: [] } } });
		turns(3, 2); // currentTurn = 5
		emit("input", { text: "change of plan", source: "interactive", streamingBehavior: "steer" });
		turns(5, 9); // currentTurn = 14: only 9 turns since the interjection
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();
		emit("turn_start", { turnIndex: 14, timestamp: 0 }); // currentTurn = 15
		const result = emit("context_with_system", { messages: [] });
		expect(result.messages[0].content).toContain("你已经连续 12 轮没有使用 todo 工具了");
	});

	it("skips injection when the model has no todo tool, but fails open when the tool set is unknown", () => {
		// No todo in the active tool set: never inject, even past the threshold.
		const without = setup({ activeTools: [] });
		without.emit("agent_start");
		without.turns(0, 10);
		expect(without.emit("context_with_system", { messages: [] })).toBeUndefined();

		// getActiveTools throwing (e.g. stale runtime during session replacement):
		// fail open so the main session keeps receiving reminders.
		const failing = setup({ activeTools: () => {
			throw new Error("stale runtime");
		} });
		failing.emit("agent_start");
		failing.turns(0, 10);
		expect(failing.emit("context_with_system", { messages: [] })).toBeDefined();
	});

	it("suppresses periodic reminders while plan mode is active and resumes after it ends", () => {
		const planContract = { role: "custom" as const, customType: "plan-mode-transition", content: "[PI PLAN MODE CONTRACT v1: PLAN]", display: false, details: { version: 1, mode: "plan" }, timestamp: 0 };
		const normalContract = { role: "custom" as const, customType: "plan-mode-transition", content: "[PI PLAN MODE CONTRACT v1: NORMAL]", display: false, details: { version: 1, mode: "normal" }, timestamp: 0 };
		const { emit, turns } = setup();
		emit("agent_start");
		turns(0, 10);
		// Plan mode active: never inject, even past the threshold.
		expect(emit("context_with_system", { messages: [planContract] })).toBeUndefined();
		turns(10, 5);
		expect(emit("context_with_system", { messages: [planContract] })).toBeUndefined();
		// Plan mode exits: the "normal" contract re-arms injection immediately
		// (the turn clocks kept running, so the reminder is already due).
		const result = emit("context_with_system", { messages: [normalContract] });
		expect(result.messages).toHaveLength(2);
		expect(result.messages[1].content).toContain("todo 工具");
	});

	it("arms suppression from a plan-mode-rejected todo call without counting it as usage", () => {
		// No contract message visible (e.g. compacted away before restore): the
		// rejected call is the only signal.
		const planRejection = {
			toolName: "todo",
			isError: true,
			result: { content: [{ type: "text", text: "Plan mode blocks tool 'todo' because it is not selected by the Plan policy." }] },
		};
		const normalContract = { role: "custom" as const, customType: "plan-mode-transition", content: "[PI PLAN MODE CONTRACT v1: NORMAL]", display: false, details: { version: 1, mode: "normal" }, timestamp: 0 };
		const { emit, turns } = setup();
		emit("agent_start");
		turns(0, 10);
		emit("tool_execution_end", planRejection);
		// Suppressed even past the threshold.
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();
		// A "normal" contract disarms suppression. Because the rejected call did
		// NOT reset the idle clock, the reminder is immediately due — this also
		// proves the rejection was not counted as todo usage.
		const result = emit("context_with_system", { messages: [normalContract] });
		expect(result.messages[1].content).toContain("你已经连续 10 轮没有使用 todo 工具了");

		// A successful todo call also disarms suppression and resets the idle clock.
		emit("tool_execution_end", planRejection);
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();
		emit("tool_execution_end", {
			toolName: "todo",
			isError: false,
			result: { details: { tasks: [{ id: 1, subject: "待办", status: "pending" }] } },
		});
		turns(10, 9);
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();
		emit("turn_start", { turnIndex: 19, timestamp: 0 });
		const after = emit("context_with_system", { messages: [] });
		expect(after.messages[0].content).toContain("- #1 待办");
	});

	it("cleans up state on session_shutdown", () => {
		const { emit, turns } = setup();
		emit("agent_start");
		turns(0, 10);
		emit("session_shutdown");
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();

		emit("agent_start");
		emit("turn_start", { turnIndex: 0, timestamp: 0 });
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();
	});

	it("does not alter settle-reminder state", () => {
		const { emit, turns, pi } = setup();
		emit("agent_start");
		emit("tool_execution_end", {
			toolName: "todo",
			isError: false,
			result: { details: { tasks: [{ id: 1, subject: "待办", status: "pending" }] } },
		});
		turns(0, 10);
		expect(emit("context_with_system", { messages: [] })).toBeDefined();
		expect(pi.sendMessage).not.toHaveBeenCalled();

		// Periodic injection did not mark the settle chain as reminded or
		// interrupt it: the settle still sends the normal follow-up reminder.
		emit("agent_settled", { aborted: false });
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		expect(pi.sendMessage.mock.calls[0][0].customType).toBe("pi-todo-reminder");
		expect(pi.sendMessage.mock.calls[0][0].display).toBe(true);
		expect(pi.sendMessage.mock.calls[0][1]).toEqual({ triggerTurn: true });
	});

	it("stays fully silent on a no_progress settle after a reminder (no passive note)", () => {
		const { emit, pi } = setup();
		emit("tool_execution_end", {
			toolName: "todo",
			isError: false,
			result: { details: { tasks: [{ id: 1, subject: "待办", status: "pending" }] } },
		});
		emit("agent_settled", { aborted: false });
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		expect(pi.sendMessage.mock.calls[0][1]).toEqual({ triggerTurn: true });

		// Same signature after the follow-up run: the infinite-loop guard
		// must not display a suppression note either.
		emit("agent_settled", { aborted: false });
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
	});

	it("pauses settle reminders while plan mode is active and resumes on exit with pre-plan progress", () => {
		const contractEntry = (mode: "plan" | "normal") => ({
			type: "custom_message",
			customType: "plan-mode-transition",
			content: `[PI PLAN MODE CONTRACT v1: ${mode === "plan" ? "PLAN" : "NORMAL"}]`,
			display: false,
			details: { version: 1, mode },
			timestamp: 0,
		});
		const branch: unknown[] = [];
		const { emit, pi } = setup({ branch });
		// Real todo progress recorded before plan mode: a settle would normally remind.
		emit("tool_execution_end", {
			toolName: "todo",
			isError: false,
			result: { details: { tasks: [{ id: 1, subject: "写实现", status: "pending" }] } },
		});

		// Entering plan mode pauses the chain: no reminder, no prompt to call a
		// tool plan mode would reject, and the armed chain is preserved.
		branch.push(contractEntry("plan"));
		emit("agent_settled", { aborted: false });
		expect(pi.sendMessage).not.toHaveBeenCalled();

		// Exiting plan mode: the first settle still reminds about the pre-plan progress.
		branch.push(contractEntry("normal"));
		emit("agent_settled", { aborted: false });
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		expect(pi.sendMessage.mock.calls[0][0].content).toContain("#1 写实现");
		expect(pi.sendMessage.mock.calls[0][1]).toEqual({ triggerTurn: true });
	});

	it("does not consume the interjection flag while plan mode is active", () => {
		const contractEntry = (mode: "plan" | "normal") => ({
			type: "custom_message",
			customType: "plan-mode-transition",
			content: `[PI PLAN MODE CONTRACT v1: ${mode === "plan" ? "PLAN" : "NORMAL"}]`,
			display: false,
			details: { version: 1, mode },
			timestamp: 0,
		});
		const branch: unknown[] = [];
		const { emit, pi } = setup({ branch });
		emit("tool_execution_end", {
			toolName: "todo",
			isError: false,
			result: { details: { tasks: [{ id: 1, subject: "写实现", status: "pending" }] } },
		});
		emit("agent_settled", { aborted: false });
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);

		// Plan mode entry is sent as a user message by the plugin; it must not
		// consume the interjection flag and silence the resumed reminder.
		branch.push(contractEntry("plan"));
		emit("before_agent_start", { messageType: "user", prompt: "/plan" });
		emit("agent_end", { messages: [{ role: "user", content: "entering plan mode" }] });
		branch.push(contractEntry("normal"));

		// Real progress after plan mode ends: the reminder fires (a consumed
		// interjection flag would have silenced this settle).
		emit("tool_execution_end", {
			toolName: "todo",
			isError: false,
			result: {
				details: {
					tasks: [
						{ id: 1, subject: "写实现", status: "completed" },
						{ id: 2, subject: "补测试", status: "pending" },
					],
				},
			},
		});
		emit("agent_settled", { aborted: false });
		expect(pi.sendMessage).toHaveBeenCalledTimes(2);
		expect(pi.sendMessage.mock.calls[1][0].content).toContain("#2 补测试");
		expect(pi.sendMessage.mock.calls[1][1]).toEqual({ triggerTurn: true });
	});

	it("pauses settle reminders from a rejected todo call even without a visible contract", () => {
		const { emit, pi } = setup();
		emit("tool_execution_end", {
			toolName: "todo",
			isError: false,
			result: { details: { tasks: [{ id: 1, subject: "写实现", status: "pending" }] } },
		});
		emit("tool_execution_end", {
			toolName: "todo",
			isError: true,
			result: { content: [{ type: "text", text: "Plan mode blocks tool 'todo' because it is not selected by the Plan policy." }] },
		});
		emit("agent_settled", { aborted: false });
		expect(pi.sendMessage).not.toHaveBeenCalled();

		// A successful todo call disarms suppression and the next settle reminds.
		emit("tool_execution_end", {
			toolName: "todo",
			isError: false,
			result: { details: { tasks: [{ id: 1, subject: "写实现", status: "completed" }, { id: 2, subject: "补测试", status: "pending" }] } },
		});
		emit("agent_settled", { aborted: false });
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
	});

	it("reads the plan contract from the session branch when the request messages lack it", () => {
		const branch: unknown[] = [];
		const { emit, turns } = setup({ branch });
		emit("agent_start");
		turns(0, 10);
		branch.push({
			type: "custom_message",
			customType: "plan-mode-transition",
			content: "[PI PLAN MODE CONTRACT v1: PLAN]",
			display: false,
			details: { version: 1, mode: "plan" },
			timestamp: 0,
		});
		expect(emit("context_with_system", { messages: [] })).toBeUndefined();
		branch.push({
			type: "custom_message",
			customType: "plan-mode-transition",
			content: "[PI PLAN MODE CONTRACT v1: NORMAL]",
			display: false,
			details: { version: 1, mode: "normal" },
			timestamp: 0,
		});
		expect(emit("context_with_system", { messages: [] })).toBeDefined();
	});

	it("prefers the request-time contract over a stale branch contract at injection time", () => {
		// On older Pi runtimes (<0.87) the plan-mode plugin shares the `context`
		// phase and restores its in-memory mode into the request messages, which
		// can be newer than the persisted branch contract. The request's own
		// contract must win in both directions.
		const contractMessage = (mode: "plan" | "normal") => ({
			role: "custom" as const,
			customType: "plan-mode-transition",
			content: `[PI PLAN MODE CONTRACT v1: ${mode === "plan" ? "PLAN" : "NORMAL"}]`,
			display: false,
			details: { version: 1, mode },
			timestamp: 0,
		});
		const contractEntry = (mode: "plan" | "normal") => ({
			type: "custom_message",
			customType: "plan-mode-transition",
			content: `[PI PLAN MODE CONTRACT v1: ${mode === "plan" ? "PLAN" : "NORMAL"}]`,
			display: false,
			details: { version: 1, mode },
			timestamp: 0,
		});

		// Stale branch "normal" + fresh request "plan": suppressed.
		const staleBranch = [contractEntry("normal")];
		const planView = setup({ branch: staleBranch });
		planView.emit("agent_start");
		planView.turns(0, 10);
		expect(planView.emit("context_with_system", { messages: [contractMessage("plan")] })).toBeUndefined();

		// Stale branch "plan" + fresh request "normal": injected.
		const stalePlanBranch = [contractEntry("plan")];
		const normalView = setup({ branch: stalePlanBranch });
		normalView.emit("agent_start");
		normalView.turns(0, 10);
		const injected = normalView.emit("context_with_system", { messages: [contractMessage("normal")] });
		expect(injected).toBeDefined();
		expect(injected.messages).toHaveLength(2);
	});
});
