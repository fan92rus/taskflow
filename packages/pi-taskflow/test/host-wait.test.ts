import test from "node:test";
import assert from "node:assert/strict";
import { bindIntercomWaitEvents, createTaskflowHost } from "../src/host.ts";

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
