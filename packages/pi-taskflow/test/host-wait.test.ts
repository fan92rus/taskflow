import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveRun, type RunState } from "taskflow-core";
import { bindIntercomWaitEvents, createTaskflowHost } from "../src/host.ts";
import taskflowPlugin from "../src/index.ts";

const pi = { on() {} } as never;

test("intercom extension event wakes a waitable host event", async () => {
	let registration: unknown;
	const handlers = new Map<string, (payload: unknown) => void>();
	const bus = {
		emit(name: string, payload: unknown) { if (name === "intercom:extension-register") registration = payload; },
		on(name: string, handler: (payload: unknown) => void) { handlers.set(name, handler); },
	};
	const host = createTaskflowHost(pi);
	bindIntercomWaitEvents({ ...pi, events: bus } as never, (event) => host.emitWaitEvent(event));
	assert.ok(registration);
	const waiting = host.waitForEvent();
	(registration as { onEvent: (payload: unknown) => void }).onEvent({ type: "message", fromSessionId: "session-2", payload: { askId: "ask-1", message: "Need approval", question: "Proceed?" } });
	assert.deepEqual(await waiting, { type: "intercom_ask", askId: "ask-1", message: "Need approval", question: "Proceed?" });
});

test("waitForEvent returns a terminal event emitted before registration", async () => {
	const host = createTaskflowHost(pi);
	host.emitWaitEvent({ type: "run_terminal", runId: "run-early", status: "completed" });
	assert.deepEqual(await host.waitForEvent(100), { type: "run_terminal", runId: "run-early", status: "completed" });
});

test("terminal run event wakes with completion status", async () => {
	const host = createTaskflowHost(pi);
	const waiting = host.waitForEvent();
	host.emitWaitEvent({ type: "run_terminal", runId: "run-done", status: "completed" });
	assert.deepEqual(await waiting, { type: "run_terminal", runId: "run-done", status: "completed" });
});

test("terminal run event wakes with failure diagnostics", async () => {
	const host = createTaskflowHost(pi);
	const waiting = host.waitForEvent();
	host.emitWaitEvent({ type: "run_terminal", runId: "run-1", status: "failed", error: "phase failed", diagnostics: ["Error: phase failed"] });
	assert.deepEqual(await waiting, { type: "run_terminal", runId: "run-1", status: "failed", error: "phase failed", diagnostics: ["Error: phase failed"] });
});

test("terminal detached run wakes the owner agent once, not secondary attachments", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "taskflow-wake-"));
	try {
		const runId = "wake-run";
		const state: RunState = {
			runId,
			flowName: "wake-flow",
			def: { name: "wake-flow", phases: [{ id: "work", type: "script", run: "true" }] },
			args: {},
			status: "failed",
			phases: { work: { id: "work", status: "failed", error: "boom", output: "first diagnostic\nsecond diagnostic" } },
			createdAt: 1,
			updatedAt: 2,
			cwd,
		};
		saveRun(state);

		const userMessages: string[] = [];
		const customMessages: unknown[] = [];
		const hostPi = {
			on() {},
			sendMessage: (message: unknown) => customMessages.push(message),
			sendUserMessage: (content: string) => userMessages.push(content),
		} as never;
		const ui = { setWidget() {}, setStatus() {} };
		const host = createTaskflowHost(hostPi, { cwd });
		host.attach(runId, ui);
		host.attach(runId, ui);

		assert.equal(userMessages.length, 1, "only the owner attachment wakes the agent");
		assert.match(userMessages[0]!, /wake-run/);
		assert.match(userMessages[0]!, /status=failed/);
		assert.match(userMessages[0]!, /failedPhase=work/);
		assert.match(userMessages[0]!, /first diagnostic/);
		assert.equal(customMessages.length, 1, "the custom result message is not duplicated either");

		const event = await host.waitForEvent(100);
		assert.equal(event?.type, "run_terminal");
		if (event?.type === "run_terminal") {
			assert.equal(event.status, "failed");
			assert.equal(event.error, "boom");
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("host wait tool is namespaced to avoid colliding with pi-subagents", () => {
	const names: string[] = [];
	taskflowPlugin({
		on() {},
		registerCommand() {},
		registerTool(tool: { name: string }) { names.push(tool.name); },
		registerMessageRenderer() {},
	} as never);
	assert.ok(names.includes("taskflow_bg_wait"), "taskflow exposes its wait tool");
	assert.ok(!names.includes("bg_wait"), "generic bg_wait belongs to another extension");
});
