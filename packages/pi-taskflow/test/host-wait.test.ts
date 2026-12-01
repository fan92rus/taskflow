import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveRun, type RunState } from "taskflow-core";
import {
	bindIntercomWaitEvents,
	createTaskflowHost,
	INTERCOM_REGISTER_EVENT,
	INTERCOM_REGISTRY_READY_EVENT,
} from "../src/host.ts";
import taskflowPlugin from "../src/index.ts";

const pi = { on() {} } as never;

/** Compare against pi-intercom/extension-api when the optional peer is installed;
 *  otherwise assert the stable wire names that host.ts falls back to. */
async function extensionApiEventNames(): Promise<{ register: string; ready: string }> {
	const fallback = { register: "intercom:extension-register", ready: "intercom:extension-registry-ready" };
	const specifier = "pi-intercom/extension-api";
	try {
		const api = await import(specifier) as {
			INTERCOM_EXTENSION_REGISTER_EVENT?: string;
			INTERCOM_EXTENSION_REGISTRY_READY_EVENT?: string;
		};
		return {
			register: typeof api.INTERCOM_EXTENSION_REGISTER_EVENT === "string" ? api.INTERCOM_EXTENSION_REGISTER_EVENT : fallback.register,
			ready: typeof api.INTERCOM_EXTENSION_REGISTRY_READY_EVENT === "string" ? api.INTERCOM_EXTENSION_REGISTRY_READY_EVENT : fallback.ready,
		};
	} catch {
		return fallback;
	}
}

test("intercom extension bridge uses real extension-api event names and wakes the host", async () => {
	const names = await extensionApiEventNames();
	assert.equal(INTERCOM_REGISTER_EVENT, names.register);
	assert.equal(INTERCOM_REGISTRY_READY_EVENT, names.ready);

	const registrations: unknown[] = [];
	const handlers = new Map<string, (payload: unknown) => void>();
	const bus = {
		emit(name: string, payload: unknown) { if (name === INTERCOM_REGISTER_EVENT) registrations.push(payload); },
		on(name: string, handler: (payload: unknown) => void) { handlers.set(name, handler); },
	};
	const piWithEvents = { on() {}, events: bus } as never;
	const host = createTaskflowHost(pi);
	bindIntercomWaitEvents(piWithEvents, (event) => host.emitWaitEvent(event));
	assert.equal(registrations.length, 1);
	// pi-intercom may emit registry-ready after our eager registration; it must
	// not register the namespace twice (the real runtime rejects duplicates).
	handlers.get(INTERCOM_REGISTRY_READY_EVENT)?.({ version: 1 });
	assert.equal(registrations.length, 1);

	const registration = registrations[0] as {
		namespace: string;
		ownerEligible: boolean;
		onReady: (channel: { unregister(): void }) => void;
		onEvent: (event: unknown) => void;
	};
	assert.equal(registration.namespace, "taskflow-wait");
	assert.equal(registration.ownerEligible, false);
	registration.onReady({ unregister() {} });

	const waiting = host.waitForEvent();
	// IntercomExtensionEvent from pi-intercom/extension-api:
	// { type: "message", fromSessionId, owner?, payload }
	registration.onEvent({ type: "message", fromSessionId: "session-2", payload: { askId: "ask-1", message: "Need approval", question: "Proceed?" } });
	assert.deepEqual(await waiting, { type: "intercom_ask", askId: "ask-1", message: "Need approval", question: "Proceed?" });
	registration.onEvent({ type: "connection", connected: true, supported: true });
	assert.equal(await host.waitForEvent(10), undefined, "non-message events do not wake the host");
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

test("host registers the intercom bridge without a namespaced or generic wait tool", () => {
	const names: string[] = [];
	const emittedEvents: string[] = [];
	taskflowPlugin({
		events: { emit(name: string) { emittedEvents.push(name); } },
		on() {},
		registerCommand() {},
		registerTool(tool: { name: string }) { names.push(tool.name); },
		registerMessageRenderer() {},
	} as never);
	assert.ok(names.includes("taskflow"), "the host tool registry is populated");
	assert.ok(!names.includes("taskflow_bg_wait"), "waiting must not keep the owner busy in a tool call");
	assert.ok(!names.includes("bg_wait"), "generic bg_wait belongs to another extension");
	assert.ok(emittedEvents.includes(INTERCOM_REGISTER_EVENT), "host wait events still receive intercom asks");
});
