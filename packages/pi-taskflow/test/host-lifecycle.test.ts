import { test } from "node:test";
import assert from "node:assert/strict";
import { createTaskflowHost } from "../src/host.ts";
import { saveRun, type RunState, readDetachedCancelRequest } from "taskflow-core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function fakePi() {
	const handlers = new Map<string, () => unknown>();
	return {
		api: { on(name: string, handler: () => unknown) { handlers.set(name, handler); } } as never,
		shutdown: async () => { await handlers.get("session_shutdown")?.(); },
	};
}

function waitForExit(child: ReturnType<ReturnType<typeof createTaskflowHost>["start"]>) {
	return new Promise<void>((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) resolve();
		else child.once("exit", () => resolve());
	});
}

test("session-owned host kills its child process on shutdown", async () => {
	const pi = fakePi();
	const host = createTaskflowHost(pi.api);
	const child = host.start("-e", "setInterval(() => {}, 10000)", { ...process.env, NODE_OPTIONS: "" });
	await pi.shutdown();
	await waitForExit(child);
	assert.ok(child.exitCode !== null || child.signalCode !== null);
});

test("stop is idempotent for a running detached run", () => {
	const cwd = mkdtempSync(join(tmpdir(), "taskflow-host-stop-"));
	try {
		const runId = "stop-idempotent";
		const state = {
			runId, flowName: "stop-test", def: { name: "stop-test", phases: [] }, args: {},
			status: "running", phases: {}, createdAt: Date.now(), updatedAt: Date.now(), cwd, detached: true,
		} as unknown as RunState;
		saveRun(state);
		const host = createTaskflowHost({} as never, { cwd });
		host.stop(runId);
		const first = readDetachedCancelRequest(cwd, runId);
		host.stop(runId);
		const second = readDetachedCancelRequest(cwd, runId);
		assert.ok(first);
		assert.ok(second);
		assert.equal(second.reason, first.reason);
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("detached ownership persists across session shutdown", async () => {
	const pi = fakePi();
	const host = createTaskflowHost(pi.api, { ownership: "detached" });
	const child = host.start("-e", "setInterval(() => {}, 10000)", { ...process.env, NODE_OPTIONS: "" });
	await pi.shutdown();
	assert.equal(child.killed, false);
	child.kill("SIGTERM");
});
