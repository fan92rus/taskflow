/**
 * Unit tests for the detached-run TUI view. The reference pattern comes from
 * pi-autoresearch's TUI tests: render with an identity theme and assert the
 * observable lines/messages without a real terminal.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyUsage, type FlowChildSnapshot, type RunState, type Taskflow } from "taskflow-core";
import { createDetachedRunView, DETACHED_RUN_RESULT_TYPE } from "../src/detached-view.ts";
import taskflowExtension from "../src/index.ts";

const def: Taskflow = {
	name: "detach-view",
	phases: [
		{ id: "prepare", type: "script", run: "true" },
		{ id: "work", type: "script", run: "true", final: true },
	],
};

function state(status: RunState["status"], phases: Record<string, string>, finalOutput = ""): RunState {
	return {
		runId: "view-run",
		flowName: def.name,
		def,
		args: {},
		status,
		phases: Object.fromEntries(Object.entries(phases).map(([id, st]) => [id, {
			id, status: st, usage: emptyUsage(), startedAt: 1, endedAt: st === "running" ? undefined : 2,
		}])),
		createdAt: 1,
		updatedAt: 1,
		cwd: ".",
		finalOutput,
	} as RunState;
}

function harness(initial: RunState | null, sequence: (RunState | null)[] = []) {
	const widgets: Array<{ key: string; content: unknown; options?: unknown }> = [];
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	const messages: any[] = [];
	const userMessages: Array<{ content: string; options?: unknown }> = [];
	const queue = [...sequence];
	const view = createDetachedRunView({
		pi: {
			sendMessage: (message: unknown, options?: unknown) => messages.push({ message, options }),
			sendUserMessage: (content: string, options?: unknown) => userMessages.push({ content, options }),
		},
		ui: {
			setWidget: (key: string, content: unknown, options?: unknown) => widgets.push({ key, content, options }),
			setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
		},
		cwd: "/tmp",
		runId: "view-run",
		load: () => queue.length ? queue.shift()! : initial,
	});
	return { view, widgets, statuses, messages, userMessages };
}

test("detached view: renders running → done → terminal result and stops", () => {
	const running = state("running", { prepare: "done", work: "running" });
	const done = state("completed", { prepare: "done", work: "done" }, "RESULT OK");
	const h = harness(running, [running, done, done]);
	h.view.poll();
	assert.equal(h.widgets.length, 1, "first poll paints the widget");
	assert.equal(h.messages.length, 0, "a running run must not post a result");
	const lines = h.widgets[0]!.content as string[];
	const text = lines.join("\n");
	assert.match(text, /prepare/);
	assert.match(text, /work/);
	assert.equal(h.statuses.length, 1, "footer status mirrors the first widget line");
	assert.equal(h.statuses[0]!.text, lines[0]);

	h.view.poll();
	assert.equal(h.widgets.length, 3, "changed phases repaint, then the widget clears on completion");
	assert.equal(h.messages.length, 1, "terminal state posts exactly one result");
	const posted = h.messages[0]!;
	assert.equal((posted.message as any).customType, DETACHED_RUN_RESULT_TYPE);
	assert.equal((posted.message as any).details.state.status, "completed");
	assert.equal((posted.message as any).details.finalOutput, "RESULT OK");
	assert.deepEqual(posted.options, { triggerTurn: false });
	assert.equal(h.userMessages.length, 1, "terminal state also wakes the owner agent exactly once");
	assert.match(h.userMessages[0]!.content, /view-run/, "wakeup names the run");
	assert.match(h.userMessages[0]!.content, /status=completed/, "wakeup carries the normalized status");
	assert.equal(h.widgets.at(-1)!.content, undefined, "widget is cleared on completion");
	assert.equal(h.statuses.at(-1)!.text, undefined, "footer status is cleared on completion");
	assert.equal(h.view.finished, true);

	h.view.poll();
	assert.equal(h.messages.length, 1, "no duplicate result after terminal state");
	assert.equal(h.userMessages.length, 1, "no duplicate agent wakeup after terminal state");
});

test("detached view: terminal wakeup carries the failed phase, stop reason and first diagnostics", () => {
	const failed = state("failed", { prepare: "done", work: "failed" });
	failed.phases.work!.error = "subagent stopped: rate limit";
	failed.phases.work!.output = "first diagnostic\nsecond diagnostic\nthird diagnostic\nfourth diagnostic";
	const h = harness(failed);
	h.view.poll();

	assert.equal(h.messages.length, 1, "the machine-visible custom message is still posted");
	assert.equal((h.messages[0]!.message as any).customType, DETACHED_RUN_RESULT_TYPE);
	assert.deepEqual(h.messages[0]!.options, { triggerTurn: false }, "custom message options stay unchanged");
	assert.equal(h.userMessages.length, 1, "exactly one agent wakeup per owner");
	const wakeup = h.userMessages[0]!.content;
	assert.match(wakeup, /view-run/, "wakeup names the run id");
	assert.match(wakeup, /status=failed/, "wakeup carries the terminal status");
	assert.match(wakeup, /stopReason=error/, "wakeup carries the failure stop reason");
	assert.match(wakeup, /failedPhase=work/, "wakeup names the failed phase");
	assert.match(wakeup, /Phase: work/);
	assert.match(wakeup, /subagent stopped: rate limit/, "wakeup carries the error");
	assert.match(wakeup, /first diagnostic\nsecond diagnostic/, "wakeup carries the first diagnostic lines");
	assert.doesNotMatch(wakeup, /fourth diagnostic/, "diagnostics stay compact");
	assert.deepEqual(h.userMessages[0]!.options, { deliverAs: "followUp" });
});

test("detached view: a throwing sendUserMessage keeps the machine-visible result and cleanup", () => {
	const messages: any[] = [];
	const widgets: Array<{ key: string; content: unknown }> = [];
	const view = createDetachedRunView({
		pi: {
			sendMessage: (message: unknown, options?: unknown) => messages.push({ message, options }),
			sendUserMessage: () => { throw new Error("racing preflight holds the wake reservation"); },
		},
		ui: {
			setWidget: (key: string, content: unknown) => widgets.push({ key, content }),
			setStatus: () => {},
		},
		cwd: "/tmp",
		runId: "view-run",
		load: () => state("completed", { work: "done" }),
	});
	assert.doesNotThrow(() => view.poll(), "a racing preflight must not throw out of the view");
	assert.equal((messages[0]!.message as any).customType, DETACHED_RUN_RESULT_TYPE, "machine-visible result delivered despite the throwing wake");
	assert.deepEqual(messages[0]!.options, { triggerTurn: false });
	assert.equal(widgets.at(-1)!.content, undefined, "widget cleanup still runs after a throwing wake");
	assert.equal(view.finished, true, "the view still terminalizes");
});

test("detached view: a throwing sendMessage (stale ctx) cannot kill the poller", () => {
	const terminals: any[] = [];
	const widgets: Array<{ key: string; content: unknown }> = [];
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	let wakeAttempts = 0;
	const view = createDetachedRunView({
		pi: {
			sendMessage: () => { throw new Error("This extension ctx is stale after session replacement or reload"); },
			sendUserMessage: () => { wakeAttempts += 1; },
		},
		ui: {
			setWidget: (key: string, content: unknown) => widgets.push({ key, content }),
			setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
		},
		cwd: "/tmp",
		runId: "view-run",
		load: () => state("completed", { work: "done" }),
		onTerminal: (event) => terminals.push(event),
	});
	assert.doesNotThrow(() => view.poll(), "a stale result ctx must not escape the timer callback");
	assert.equal(terminals.length, 1, "the machine-visible terminal event is still emitted");
	assert.equal(terminals[0]!.status, "completed");
	assert.equal(wakeAttempts, 1, "the contained wake path still runs after a failed result send");
	assert.equal(widgets.at(-1)!.content, undefined, "widget cleanup runs after a failed result send");
	assert.equal(statuses.at(-1)!.text, undefined, "footer cleanup runs after a failed result send");
	assert.equal(view.finished, true, "the view still terminalizes");
});

test("detached view: a throwing ui surface cannot kill the poller", () => {
	const terminals: any[] = [];
	const messages: any[] = [];
	const view = createDetachedRunView({
		pi: { sendMessage: (message: unknown) => messages.push(message) },
		ui: {
			setWidget: () => { throw new Error("This extension ctx is stale after session replacement or reload"); },
			setStatus: () => { throw new Error("This extension ctx is stale after session replacement or reload"); },
		},
		cwd: "/tmp",
		runId: "view-run",
		load: () => state("completed", { work: "done" }),
		onTerminal: (event) => terminals.push(event),
	});
	assert.doesNotThrow(() => view.poll(), "a stale ui ctx must not escape the timer callback");
	assert.equal(terminals.length, 1, "the terminal event does not depend on widget cleanup");
	assert.equal(messages.length, 1, "the terminal result is still posted");
	assert.equal(view.finished, true);
});

test("detached view: idle session reserves wake; held reservation appends only", () => {
	const sessionManager = { getSessionId: () => "reservation-test-session" };
	const emit = (messages: unknown[]) => createDetachedRunView({
		pi: { sendMessage: (message) => messages.push(message), sendUserMessage: () => messages.push("wake") },
		ui: { setWidget: () => {} }, cwd: "/tmp", runId: "view-run",
		load: () => state("completed", { work: "done" }), isIdle: () => true, sessionManager,
	});
	const first: unknown[] = [];
	emit(first).poll();
	assert.equal(first.at(-1), "wake");
	const second: unknown[] = [];
	emit(second).poll();
	assert.equal(second.includes("wake"), false);
	assert.equal((second[0] as any).customType, DETACHED_RUN_RESULT_TYPE);
});

test("detached view: a failed reserved wake latches nothing; the next completion wakes (R1-b1)", () => {
	const sessionManager = { getSessionId: () => "latch-test-session" };
	let throwing = true;
	const view = createDetachedRunView({
		pi: {
			sendMessage: () => {},
			sendUserMessage: () => { if (throwing) throw new Error("racing preflight"); },
		},
		ui: { setWidget: () => {} }, cwd: "/tmp", runId: "view-run",
		load: () => state("completed", { work: "done" }), isIdle: () => true, sessionManager,
	});
	assert.doesNotThrow(() => view.poll(), "the failed wake must not throw out of the view");
	throwing = false;
	const next: unknown[] = [];
	createDetachedRunView({
		pi: { sendMessage: (message) => next.push(message), sendUserMessage: () => next.push("wake") },
		ui: { setWidget: () => {} }, cwd: "/tmp", runId: "view-run-2",
		load: () => state("completed", { work: "done" }), isIdle: () => true, sessionManager,
	}).poll();
	assert.equal(next.includes("wake"), true, "a failed wake must not suppress the next legitimate wake within the TTL");
});

test("detached view: throwing isIdle/getSessionId degrades to append-only and still cleans up (R1-b2)", () => {
	const messages: any[] = [];
	const widgets: Array<{ key: string; content: unknown }> = [];
	const view = createDetachedRunView({
		pi: { sendMessage: (message, options) => messages.push({ message, options }), sendUserMessage: () => messages.push("wake") },
		ui: { setWidget: (key, content) => widgets.push({ key, content }) }, cwd: "/tmp", runId: "view-run",
		load: () => state("completed", { work: "done" }),
		isIdle: () => { throw new Error("stale ctx"); },
		sessionManager: { getSessionId: () => { throw new Error("stale ctx"); } },
	});
	assert.doesNotThrow(() => view.poll(), "coordination failures must not escape the poller");
	assert.equal(messages.includes("wake"), false, "no wake attempt after a coordination failure");
	assert.equal((messages[0]!.message as any).customType, DETACHED_RUN_RESULT_TYPE, "machine-visible result still delivered");
	assert.equal(widgets.at(-1)!.content, undefined, "cleanup still runs");
});

test("detached view: compact footer shows the nested child only while the flow runs", () => {
	const flowDef: Taskflow = { name: "footer-flow", phases: [{ id: "flow", type: "flow", use: "nested", final: true }] };
	function flowState(runStatus: RunState["status"], flowStatus: string, childStatus: FlowChildSnapshot["status"]): RunState {
		return {
			runId: "view-run",
			flowName: flowDef.name,
			def: flowDef,
			args: {},
			status: runStatus,
			createdAt: 1,
			updatedAt: 2,
			cwd: ".",
			phases: {
				flow: {
					id: "flow",
					status: flowStatus as any,
					usage: emptyUsage(),
					startedAt: 1,
					...(flowStatus === "running" ? {} : { endedAt: 2 }),
					subProgress: { done: flowStatus === "running" ? 0 : 1, total: 1, running: flowStatus === "running" ? 1 : 0, failed: 0 },
					childSnapshot: [{ id: "work", status: childStatus }],
				},
			},
		} as RunState;
	}
	const running = flowState("running", "running", "running");
	const flowDone = flowState("running", "done", "done");
	const completed = flowState("completed", "done", "done");
	const h = harness(running, [running, flowDone, completed]);
	h.view.poll();
	assert.match(h.statuses.at(-1)!.text ?? "", /flow › work/, "running footer names the active child");
	h.view.poll();
	assert.ok(!(h.statuses.at(-1)!.text ?? "").includes("work"), "a finished flow drops the child from the footer");
	h.view.poll();
	assert.equal(h.statuses.at(-1)!.text, undefined, "terminal view clears the footer");
});

test("detached view: secondary watcher posts neither result nor agent wakeup", () => {
	const messages: any[] = [];
	const userMessages: any[] = [];
	const view = createDetachedRunView({
		pi: {
			sendMessage: (message: unknown) => messages.push(message),
			sendUserMessage: (content: string) => userMessages.push(content),
		},
		ui: { setWidget: () => {} },
		cwd: "/tmp",
		runId: "view-run",
		load: () => state("completed", { work: "done" }),
		emitResult: false,
	});
	view.poll();
	view.poll();
	assert.equal(messages.length, 0, "no duplicate custom result for a secondary watcher");
	assert.equal(userMessages.length, 0, "no duplicate agent wakeup for a secondary watcher");
	assert.equal(view.finished, true);
});

test("detached view: paints compact progress below the editor without detail lines", () => {
	const running = state("running", { prepare: "done", work: "running" });
	(running.def.phases[1] as any) = { id: "work", type: "agent", task: "SECRET PROMPT", agent: "executor", model: "provider/model", tools: ["read", "grep"], timeout: 12000 };
	running.phases.work!.liveText = "reading src/detached-view.ts";
	const h = harness(running);
	h.view.poll();

	const paint = h.widgets[0]!;
	assert.deepEqual(paint.options, { placement: "belowEditor" }, "detached progress is visible in the live TUI");
	const lines = paint.content as string[];
	const text = lines.join("\n");
	assert.doesNotMatch(text, /^phase:/m, "no phase detail line");
	assert.doesNotMatch(text, /^params:/m, "no agent/model/tools/timeout dump");
	assert.doesNotMatch(text, /SECRET PROMPT/, "phase prompts never leak into the widget");
	assert.match(text, /prepare/);
	assert.match(text, /work/);
	assert.match(text, /› reading src\/detached-view\.ts/, "the live activity sub-line remains");

	const status = h.statuses[0]!.text;
	assert.ok(status?.includes("detach-view"), "footer names the flow");
	assert.ok(status?.includes("reading src/detached-view.ts"), "footer carries the compact activity");
	assert.doesNotMatch(status!, /agent=|model=|tools=|timeout=/);
});

test("detached view: repaints when live activity changes and falls back to the header", () => {
	const first = state("running", { work: "running" });
	first.phases.work!.liveText = `first activity\nsecond line`;
	const second = state("running", { work: "running" });
	second.phases.work!.liveText = "latest activity";
	const plain = state("running", { work: "running" });
	const h = harness(plain, [first, second]);
	h.view.poll();
	assert.match(h.statuses.at(-1)!.text!, /first activity second line/, "footer carries the normalized live text");
	assert.deepEqual(h.widgets.at(-1)!.options, { placement: "belowEditor" });

	h.view.poll();
	assert.equal(h.widgets.filter((paint) => paint.content !== undefined).length, 2, "activity changes repaint");
	assert.match(h.statuses.at(-1)!.text!, /latest activity/);
	assert.match((h.widgets.at(-1)!.content as string[]).join("\n"), /› latest activity/);
	h.view.poll();
	const lines = h.widgets.at(-1)!.content as string[];
	assert.equal(h.statuses.at(-1)!.text, lines[0], "without liveText the footer mirrors the first rendered line");
});

function flowState(status: RunState["status"], childIds: string[], runningChild?: string): RunState {
	const s = state(status, { flow: status === "running" ? "running" : "done" });
	s.def = { name: def.name, phases: [{ id: "flow", type: "flow", use: "nested" }] } as Taskflow;
	s.phases.flow!.subProgress = {
		done: childIds.length - (runningChild ? 1 : 0),
		total: childIds.length,
		running: runningChild ? 1 : 0,
		failed: 0,
	};
	s.phases.flow!.childSnapshot = childIds.map((id) => ({
		id,
		status: id === runningChild ? "running" : status === "running" ? "pending" : "done",
	})) as any;
	return s;
}

test("detached view: a nested child transition repaints even when parent activity is unchanged", () => {
	const first = flowState("running", ["plan", "work", "gates"], "work");
	const second = flowState("running", ["plan", "work", "gates"], "gates");
	const h = harness(first, [first, second]);
	h.view.poll();
	assert.match((h.widgets.at(-1)!.content as string[]).join("\n"), /work/);
	h.view.poll();
	const painted = h.widgets.filter((paint) => paint.content !== undefined);
	assert.equal(painted.length, 2, "child status changes repaint the widget without a parent liveText change");
	assert.match((painted.at(-1)!.content as string[]).join("\n"), /gates/);
	assert.match(h.statuses.at(-1)!.text!, /gates/, "footer names the active nested stage");
});

test("detached view: footer shows the active nested stage while a flow runs", () => {
	const running = flowState("running", ["plan", "work"], "work");
	running.phases.flow!.liveText = "work activity";
	const h = harness(running);
	h.view.poll();
	assert.match(h.statuses[0]!.text!, /detach-view › flow › work › work activity/);
});

test("detached view: tolerates load errors and terminalizes after a vanished run", () => {
	let calls = 0;
	const missing: any[] = [];
	const view = createDetachedRunView({
		pi: { sendMessage: (message: unknown) => missing.push(message) },
		ui: { setWidget: () => {} },
		cwd: "/tmp",
		runId: "view-run",
		load: () => {
			calls += 1;
			if (calls === 1) throw new Error("transient store read");
			return calls === 2 ? state("running", { work: "running" }) : null;
		},
		onMissing: () => missing.push("missing"),
	});
	view.poll();
	assert.equal(view.finished, false, "a failed read must not kill the view");
	view.poll();
	view.poll();
	assert.equal(view.finished, true);
	assert.equal(missing.at(-2), "missing");
	assert.equal((missing.at(-1) as any).details.state, null);
});

// Seeded PBT (no external dependency, mirroring the pi-autoresearch PBT
// convention of a reproducible printed seed): across arbitrary interleavings
// of snapshots, the view must never paint after termination, must post exactly
// one result, and must not repaint an identical snapshot.
function seeded(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6D2B79F5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

test("detached view property: 64 seeded snapshot sequences keep terminal invariants (seed=20261129)", () => {
	const rand = seeded(20261129);
	for (let caseNo = 0; caseNo < 64; caseNo += 1) {
		const length = 1 + Math.floor(rand() * 12);
		const sequence: RunState[] = [];
		const terminalAt = Math.floor(rand() * length);
		for (let i = 0; i < length; i += 1) {
			const status: RunState["status"] = i < terminalAt ? "running" : "completed";
			sequence.push(state(status, { work: status === "running" ? "running" : "done" }, status === "running" ? "" : `OUT-${caseNo}`));
		}
		const widgets: unknown[] = [];
		const messages: unknown[] = [];
		const view = createDetachedRunView({
			pi: { sendMessage: (m: unknown) => messages.push(m) },
			ui: { setWidget: (_key: string, content: unknown) => widgets.push(content) },
			cwd: "/tmp",
			runId: `view-${caseNo}`,
			load: () => sequence.shift() ?? null,
		});
		for (let i = 0; i < length + 2; i += 1) view.poll();
		assert.equal(messages.length, 1, `case ${caseNo}: exactly one terminal result`);
		assert.equal(widgets.length >= 2, true, `case ${caseNo}: at least one paint and one clear`);
		assert.equal(widgets.at(-1), undefined, `case ${caseNo}: widget cleared at terminal state`);
		assert.equal(view.finished, true);
	}
});

function componentText(component: any): string {
	if (typeof component?.text === "string") return component.text;
	if (Array.isArray(component?.children)) return component.children.map(componentText).join("\n");
	return "";
}

test("detached result renderer honors the host expanded flag", () => {
	let renderer: ((message: any, options: any, theme: any) => any) | undefined;
	taskflowExtension({
		registerMessageRenderer: (_type: string, fn: typeof renderer) => { renderer = fn; },
		on: () => {},
		registerTool: () => {},
		registerCommand: () => {},
		hasUI: false,
	} as any);
	assert.equal(typeof renderer, "function", "the extension registers the detached result renderer");
	const completed = state("completed", { work: "done" }, "FINAL OUTPUT");
	const message = { details: { state: completed, finalOutput: "FINAL OUTPUT" } };
	const theme: any = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
	const collapsed = componentText(renderer!(message, { expanded: false }, theme));
	const expanded = componentText(renderer!(message, { expanded: true }, theme));
	assert.match(collapsed, /Ctrl\+O to expand/);
	assert.doesNotMatch(collapsed, /─── Result ───/);
	assert.match(expanded, /─── Result ───/);
	assert.match(expanded, /FINAL OUTPUT/, "Ctrl+O reveals the detached final output");
});

test("detached view: start/stop drives the injected timer", () => {
	let tick: (() => void) | undefined;
	let cleared = 0;
	const widgets: unknown[] = [];
	const view = createDetachedRunView({
		pi: { sendMessage: () => {} },
		ui: { setWidget: (_key: string, content: unknown) => widgets.push(content) },
		cwd: "/tmp",
		runId: "view-run",
		load: () => state("running", { work: "running" }),
		setInterval: (fn) => { tick = fn as () => void; return "timer"; },
		clearInterval: () => { cleared += 1; },
	});
	view.start();
	assert.equal(typeof tick, "function");
	assert.equal(widgets.length, 1, "start() polls immediately");
	tick!();
	assert.equal(widgets.length, 1, "identical snapshots do not repaint");
	view.stop();
	assert.equal(cleared, 1);
	assert.equal(view.finished, true);
});

test("detached view: truncated flow footer names the active child model and cost", () => {
	const running = state("running", { flow: "running" });
	const children: FlowChildSnapshot[] = Array.from({ length: 13 }, (_, i) => ({
		id: `c${String(i).padStart(2, "0")}`,
		status: i === 8 ? "running" : "done",
		...(i === 8
			? {
					model: "vllm-router/qwen4-35b-a3b",
					usage: { input: 1200, output: 300, cacheRead: 40, cacheWrite: 5, cost: 0.38 },
				}
			: {}),
	}));
	running.phases.flow = {
		id: "flow",
		status: "running",
		usage: emptyUsage(),
		subProgress: { done: 8, total: 13, running: 1, failed: 0 },
		childSnapshot: children,
	};
	const h = harness(running);
	h.view.poll();
	const footer = h.statuses[0]?.text ?? "";
	assert.match(footer, /flow › c08/, "footer names the active nested stage");
	assert.match(footer, /qwen4-35b-a3b/, "footer uses the short model id");
	assert.match(footer, /\$0\.38/, "footer shows accumulated child cost");
	assert.doesNotMatch(footer, /vllm-router\//, "provider prefix is not rendered in the footer");
});
