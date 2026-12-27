import { describe, expect, it } from "vitest";
import {
	incompleteTasks,
	isPlanModeRejection,
	nextReminderInterval,
	PERIODIC_REMINDER_MAX_TURNS,
	PERIODIC_REMINDER_TURNS,
	PERIODIC_TODO_TURNS,
	planContractMode,
	planContractModeFromEntries,
	REMINDER_STOP_MARKER,
	renderPeriodicReminderContent,
	renderReminderContent,
	shouldInjectPeriodicReminder,
	shouldRemind,
	signatureOf,
	type PeriodicState,
	type Task,
} from "./guard.ts";

const t = (id: number, status: Task["status"], subject = `task ${id}`): Task => ({ id, subject, status });

describe("incompleteTasks", () => {
	it("keeps pending and in_progress", () => {
		const tasks = [t(1, "pending"), t(2, "in_progress"), t(3, "completed"), t(4, "deleted")];
		expect(incompleteTasks(tasks).map((x) => x.id)).toEqual([1, 2]);
	});

	it("returns empty for all-completed or empty input", () => {
		expect(incompleteTasks([t(1, "completed")])).toEqual([]);
		expect(incompleteTasks([])).toEqual([]);
	});
});

describe("signatureOf", () => {
	it("is order-independent", () => {
		expect(signatureOf([t(1, "pending"), t(2, "in_progress")])).toBe(signatureOf([t(2, "in_progress"), t(1, "pending")]));
	});

	it("ignores completed and deleted tasks", () => {
		const base = signatureOf([t(1, "pending")]);
		expect(signatureOf([t(1, "pending"), t(2, "completed"), t(3, "deleted")])).toBe(base);
	});

	it("changes when a status changes", () => {
		expect(signatureOf([t(1, "pending")])).not.toBe(signatureOf([t(1, "completed")]));
	});

	it("changes when a task is added", () => {
		expect(signatureOf([t(1, "pending")])).not.toBe(signatureOf([t(1, "pending"), t(2, "pending")]));
	});
});

describe("shouldRemind", () => {
	const tasks = [t(1, "in_progress"), t(2, "pending")];
	const sig = signatureOf(tasks);

	it("reminds on first settle with unfinished tasks", () => {
		expect(shouldRemind(tasks, undefined, false)).toEqual({ remind: true, nextSignature: sig, reason: undefined });
	});

	it("stays silent with reason no_progress when signature unchanged (infinite-loop guard)", () => {
		expect(shouldRemind(tasks, sig, false)).toEqual({ remind: false, nextSignature: sig, reason: "no_progress" });
	});

	it("reminds again after progress (a task completed)", () => {
		const progressed: Task[] = [t(1, "completed"), t(2, "pending")];
		expect(shouldRemind(progressed, sig, false).remind).toBe(true);
	});

	it("reminds again after a new task appears", () => {
		const grew: Task[] = [...tasks, t(3, "pending")];
		expect(shouldRemind(grew, sig, false).remind).toBe(true);
	});

	it("never reminds on abort and resets the signature", () => {
		expect(shouldRemind(tasks, undefined, true)).toEqual({ remind: false, nextSignature: undefined, reason: "aborted" });
		expect(shouldRemind(tasks, sig, true)).toEqual({ remind: false, nextSignature: undefined, reason: "aborted" });
	});

	it("does not remind when all done and resets the signature", () => {
		expect(shouldRemind([t(1, "completed")], sig, false)).toEqual({ remind: false, nextSignature: undefined, reason: "all_done" });
	});

	// Chain-stop requests ("静音一轮"): sources are a user interjection or
	// the model's own stop marker — same settle semantics either way.
	it("stays silent when stopped and aligns the baseline to the current signature", () => {
		expect(shouldRemind(tasks, sig, false, true)).toEqual({ remind: false, nextSignature: sig, reason: "stopped" });
	});

	it("silences the stop request even if the signature changed (agent made progress before stopping)", () => {
		const progressed: Task[] = [t(1, "completed"), t(2, "pending")];
		expect(shouldRemind(progressed, sig, false, true)).toEqual({ remind: false, nextSignature: signatureOf(progressed), reason: "stopped" });
	});

	it("resumes reminding after a stop request once the user asks to continue and the agent stops early again", () => {
		// 1. interruption settle: silent, baseline aligned
		const after = shouldRemind(tasks, sig, false, true);
		// 2. no work done → signature guard keeps it silent
		expect(shouldRemind(tasks, after.nextSignature, false).remind).toBe(false);
		// 3. agent makes progress then stops early → remind again
		const progressed: Task[] = [t(1, "completed"), t(2, "pending")];
		expect(shouldRemind(progressed, after.nextSignature, false).remind).toBe(true);
	});

	it("all_done takes precedence over a stop request (natural completion needs no closure note)", () => {
		expect(shouldRemind([t(1, "completed")], sig, false, true)).toEqual({ remind: false, nextSignature: undefined, reason: "all_done" });
	});

	it("all_done takes precedence over the no_progress check", () => {
		// Empty incomplete set means signatureOf([]) === "" — never let that
		// look like "no progress" when the last signature was also empty.
		expect(shouldRemind([], undefined, false)).toEqual({ remind: false, nextSignature: undefined, reason: "all_done" });
	});

	it("all_done takes precedence over abort and a stop request", () => {
		const done: Task[] = [t(1, "completed"), t(2, "deleted")];
		expect(shouldRemind(done, sig, true, false)).toEqual({ remind: false, nextSignature: undefined, reason: "all_done" });
		expect(shouldRemind(done, sig, false, true)).toEqual({ remind: false, nextSignature: undefined, reason: "all_done" });
		expect(shouldRemind([], undefined, true, true)).toEqual({ remind: false, nextSignature: undefined, reason: "all_done" });
	});

	it("abort takes precedence over a stop request and resets the signature", () => {
		expect(shouldRemind(tasks, sig, true, true)).toEqual({ remind: false, nextSignature: undefined, reason: "aborted" });
	});

	it("behaves exactly as before when stopRequested is omitted (regression)", () => {
		expect(shouldRemind(tasks, undefined, false)).toEqual({ remind: true, nextSignature: sig, reason: undefined });
		expect(shouldRemind(tasks, sig, false)).toEqual({ remind: false, nextSignature: sig, reason: "no_progress" });
		expect(shouldRemind(tasks, undefined, true)).toEqual({ remind: false, nextSignature: undefined, reason: "aborted" });
	});
});

describe("renderReminderContent", () => {
	it("lists in_progress before pending with group headers and id/subject lines", () => {
		const content = renderReminderContent([t(5, "pending", "写文档"), t(2, "in_progress", "写测试"), t(9, "pending", "发布")]);
		expect(content).toContain("- #2 写测试");
		expect(content).toContain("进行中：");
		expect(content).toContain("待办：");
		expect(content.indexOf("进行中：")).toBeLessThan(content.indexOf("#2"));
		expect(content.indexOf("#2")).toBeLessThan(content.indexOf("待办："));
		expect(content.indexOf("待办：")).toBeLessThan(content.indexOf("#5"));
		expect(content.indexOf("#5")).toBeLessThan(content.indexOf("#9"));
		expect(content).toContain("请继续执行");
	});

	it("omits an empty group section", () => {
		const content = renderReminderContent([t(1, "pending")]);
		expect(content).not.toContain("进行中：");
		expect(content).toContain("待办：");
	});

	it("includes the codemode efficiency hint only when the codemode tool is available", () => {
		expect(renderReminderContent([t(1, "pending"), t(2, "in_progress")], true)).toContain("codemode");
		expect(renderReminderContent([t(1, "pending")], false)).not.toContain("codemode");
	});

	it("includes the stop-marker instruction for the model to judge continuation", () => {
		const content = renderReminderContent([t(1, "pending")]);
		expect(content).toContain(REMINDER_STOP_MARKER);
		expect(content).toContain("无法再推进");
		expect(content).toContain("不要在任何地方提及或复述该标记");
	});
});

describe("planContractMode", () => {
	const contract = (mode: "plan" | "normal") => ({
		role: "custom",
		customType: "plan-mode-transition",
		content: "[PI PLAN MODE CONTRACT v1]",
		display: false,
		details: { version: 1, mode },
		timestamp: 0,
	});

	it("returns undefined when no contract message is visible", () => {
		expect(planContractMode([])).toBeUndefined();
		expect(
			planContractMode([
				{ role: "user", content: "hi" },
				{ role: "custom", customType: "pi-todo-reminder-periodic", content: "x", display: false, timestamp: 0 },
			]),
		).toBeUndefined();
	});

	it("reads the contract mode and lets the newest transition win", () => {
		expect(planContractMode([contract("plan")])).toBe("plan");
		expect(planContractMode([contract("plan"), { role: "user", content: "hi" }])).toBe("plan");
		expect(planContractMode([contract("plan"), contract("normal")])).toBe("normal");
		expect(planContractMode([contract("normal"), contract("plan")])).toBe("plan");
	});

	it("treats a contract with an unrecognized mode as normal", () => {
		expect(
			planContractMode([{ role: "custom", customType: "plan-mode-transition", content: "x", display: false, timestamp: 0 }]),
		).toBe("normal");
	});

	it("fails open to normal for a prefixed legacy NORMAL contract without details", () => {
		expect(
			planContractMode([
				{
					role: "custom",
					customType: "plan-mode-transition",
					content: "legacy prefix [PI PLAN MODE CONTRACT v1: NORMAL]",
					display: false,
					timestamp: 0,
				},
			]),
		).toBe("normal");
	});

	it("still recognizes plan contracts without details, prefixed or exact", () => {
		expect(
			planContractMode([
				{
					role: "custom",
					customType: "plan-mode-transition",
					content: "legacy prefix [PI PLAN MODE CONTRACT v1: PLAN]",
					display: false,
					timestamp: 0,
				},
			]),
		).toBe("plan");
		expect(
			planContractMode([
				{
					role: "custom",
					customType: "plan-mode-transition",
					content: "[PI PLAN MODE CONTRACT v1: PLAN]",
					display: false,
					timestamp: 0,
				},
			]),
		).toBe("plan");
	});
});

describe("planContractModeFromEntries", () => {
	const entry = (mode: "plan" | "normal") => ({
		type: "custom_message",
		customType: "plan-mode-transition",
		content: `[PI PLAN MODE CONTRACT v1: ${mode === "plan" ? "PLAN" : "NORMAL"}]`,
		display: false,
		details: { version: 1, mode },
		timestamp: 0,
	});

	it("returns undefined when the branch carries no contract", () => {
		expect(planContractModeFromEntries([])).toBeUndefined();
		expect(
			planContractModeFromEntries([
				{ type: "message", message: { role: "user", content: "hi" } },
				{ type: "custom", customType: "pi-todo-reminder-state", data: {} },
			]),
		).toBeUndefined();
	});

	it("reads the newest contract on the branch and ignores other entry types", () => {
		expect(planContractModeFromEntries([entry("plan")])).toBe("plan");
		expect(planContractModeFromEntries([entry("plan"), { type: "message", message: { role: "user" } }])).toBe("plan");
		expect(planContractModeFromEntries([entry("plan"), entry("normal")])).toBe("normal");
		expect(planContractModeFromEntries([entry("normal"), entry("plan")])).toBe("plan");
	});
});

describe("isPlanModeRejection", () => {
	const rejection = {
		content: [{ type: "text", text: "Plan mode blocks tool 'todo' because it is not selected by the Plan policy." }],
	};

	it("matches text-block error results from Pi's createErrorToolResult", () => {
		expect(isPlanModeRejection(rejection)).toBe(true);
		expect(isPlanModeRejection({ content: "Plan mode blocks tool 'todo' because it is not selected." })).toBe(true);
	});

	it("rejects unrelated error results and missing content", () => {
		expect(isPlanModeRejection({ content: [{ type: "text", text: "Validation failed" }] })).toBe(false);
		expect(isPlanModeRejection({ content: [{ type: "image", data: "..." }] })).toBe(false);
		expect(isPlanModeRejection(undefined)).toBe(false);
		expect(isPlanModeRejection({})).toBe(false);
	});
});

describe("shouldInjectPeriodicReminder", () => {
	const state = (overrides: Partial<PeriodicState> = {}): PeriodicState => ({
		currentTurn: 0,
		lastTodoTurn: 0,
		lastUserTurn: 0,
		lastReminderTurn: 0,
		reminderInterval: PERIODIC_REMINDER_TURNS,
		...overrides,
	});

	it("defaults to 10/10 thresholds", () => {
		expect(PERIODIC_TODO_TURNS).toBe(10);
		expect(PERIODIC_REMINDER_TURNS).toBe(10);
		expect(PERIODIC_REMINDER_MAX_TURNS).toBe(25);
	});

	it("survives 9 idle turns and fires on turn 10 with no todo snapshot", () => {
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 9 }))).toBe(false);
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 10 }))).toBe(true);
	});

	it("requires the reminder clock to have elapsed too", () => {
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 10, lastReminderTurn: 1 }))).toBe(false);
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 11, lastReminderTurn: 1 }))).toBe(true);
	});

	it("requires the todo clock to have elapsed independently", () => {
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 10, lastTodoTurn: 1 }))).toBe(false);
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 11, lastTodoTurn: 1 }))).toBe(true);
	});

	it("recomputes the next trigger after either clock advances", () => {
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 10, lastTodoTurn: 10, lastReminderTurn: 0 }))).toBe(false);
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 20, lastTodoTurn: 10, lastReminderTurn: 0 }))).toBe(true);
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 20, lastTodoTurn: 10, lastReminderTurn: 10 }))).toBe(true);
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 20, lastTodoTurn: 11, lastReminderTurn: 10 }))).toBe(false);
	});

	it("grants a grace window from a streaming user interjection via lastUserTurn", () => {
		// Interjection at turn 5 with no todo usage: no reminder until turn 15.
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 14, lastUserTurn: 5 }))).toBe(false);
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 15, lastUserTurn: 5 }))).toBe(true);
	});

	it("uses the more recent of lastTodoTurn and lastUserTurn as the idle baseline", () => {
		// Todo used at 8, user interjected at 5: baseline is the todo call at 8.
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 15, lastTodoTurn: 8, lastUserTurn: 5 }))).toBe(false);
		// Todo used at 3, user interjected at 5: baseline is the interjection at 5.
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 14, lastTodoTurn: 3, lastUserTurn: 5 }))).toBe(false);
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 15, lastTodoTurn: 3, lastUserTurn: 5 }))).toBe(true);
	});

	it("grows the reminder gap by 5 after each injection, capped at 25", () => {
		expect(nextReminderInterval(10)).toBe(15);
		expect(nextReminderInterval(15)).toBe(20);
		expect(nextReminderInterval(20)).toBe(25);
		expect(nextReminderInterval(25)).toBe(25);
	});

	it("waits out the backoff interval since the last reminder", () => {
		// First reminder at turn 10 → gap 15: turn 24 is still backed off, turn 25 fires.
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 24, lastReminderTurn: 10, reminderInterval: 15 }))).toBe(false);
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 25, lastReminderTurn: 10, reminderInterval: 15 }))).toBe(true);
		// Second reminder at turn 25 → gap 20: turn 44 is still backed off, turn 45 fires.
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 44, lastReminderTurn: 25, reminderInterval: 20 }))).toBe(false);
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 45, lastReminderTurn: 25, reminderInterval: 20 }))).toBe(true);
		// Capped at 25: turn 69 is still backed off after an injection at turn 45, turn 70 fires.
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 69, lastReminderTurn: 45, reminderInterval: 25 }))).toBe(false);
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 70, lastReminderTurn: 45, reminderInterval: 25 }))).toBe(true);
		// The todo clock still applies independently while backed off.
		expect(shouldInjectPeriodicReminder(state({ currentTurn: 25, lastTodoTurn: 20, lastReminderTurn: 10, reminderInterval: 15 }))).toBe(false);
	});
});

describe("renderPeriodicReminderContent", () => {
	it("firmly asks for an actual todo call when there is no todo snapshot or the list is empty", () => {
		for (const tasks of [undefined, [] as Task[]]) {
			const content = renderPeriodicReminderContent(tasks, 10);
			expect(content).toBe(
				"[自动提醒] 你已经连续 10 轮没有使用 todo 工具了。如果当前任务包含多个步骤，请立即调用 todo 工具创建任务列表并跟踪进度，后续每有进展就更新任务状态；不要只在思考中计划而不实际调用工具。",
			);
			expect(content).not.toContain("可忽略本提醒");
			expect(content).not.toContain("当前未完成任务：");
		}
	});

	it("firmly asks for an actual todo call when all tasks are completed/deleted", () => {
		const content = renderPeriodicReminderContent([t(1, "completed"), t(2, "deleted")], 12);
		expect(content).toContain("你已经连续 12 轮没有使用 todo 工具了");
		expect(content).toContain("请立即调用 todo 工具创建任务列表并跟踪进度");
		expect(content).not.toContain("可忽略本提醒");
		expect(content).not.toContain("当前未完成任务：");
		expect(content).not.toContain("#1");
	});

	it("says a long-running task reminder may be ignored and coarse tasks split when a task list exists", () => {
		const content = renderPeriodicReminderContent([t(1, "pending", "大重构")], 30);
		expect(content).toContain("若你正在持续处理同一任务且计划未变，可忽略本提醒，无需为此调用 todo");
		expect(content).toContain("若该任务还需很多轮，可将其拆成更小的 todo 项");
	});

	it("lists only unfinished tasks grouped in_progress then pending, sorted by id", () => {
		const content = renderPeriodicReminderContent(
			[t(9, "pending", "发布"), t(2, "in_progress", "写测试"), t(3, "completed", "完成"), t(5, "pending", "写文档"), t(4, "deleted", "删除")],
			10,
		);
		expect(content).toContain("你已经连续 10 轮没有使用 todo 工具更新任务列表了");
		expect(content).toContain("当前未完成任务：");
		expect(content).toContain("进行中：");
		expect(content).toContain("待办：");
		expect(content).toContain("- #2 写测试");
		expect(content).toContain("- #5 写文档");
		expect(content).toContain("- #9 发布");
		expect(content).not.toContain("#3");
		expect(content).not.toContain("#4");
		expect(content.indexOf("进行中：")).toBeLessThan(content.indexOf("#2"));
		expect(content.indexOf("#2")).toBeLessThan(content.indexOf("待办："));
		expect(content.indexOf("待办：")).toBeLessThan(content.indexOf("#5"));
		expect(content.indexOf("#5")).toBeLessThan(content.indexOf("#9"));
	});

	it("never includes the stop marker or codemode hint", () => {
		for (const content of [
			renderPeriodicReminderContent(undefined, 10),
			renderPeriodicReminderContent([t(1, "pending")], 10),
		]) {
			expect(content).not.toContain(REMINDER_STOP_MARKER);
			expect(content).not.toContain("codemode");
		}
	});
});
