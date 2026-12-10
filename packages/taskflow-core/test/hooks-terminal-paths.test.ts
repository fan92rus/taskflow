/** Terminal report/cleanup lifecycle: hooks fire and their outcome is durable
 *  on EVERY terminal path — success, phase failure, and pre-execution failure.
 *  Incident pi-agile-2nqh: report/cleanup never ran when an earlier phase failed,
 *  and the hook dispatch outcome was discarded (no durable evidence). */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { AgentConfig } from "../src/agents.ts";
import { executeTaskflow, type RuntimeDeps } from "../src/runtime.ts";
import type { RunResult, RunOptions } from "../src/runner-core.ts";
import type { Taskflow } from "../src/schema.ts";
import type { RunState } from "../src/store.ts";
import { emptyUsage } from "../src/usage.ts";

const AGENTS: AgentConfig[] = [
	{ name: "a", description: "test agent", systemPrompt: "", source: "user", filePath: "" },
];

function tmpDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "tf-hooks-term-"));
}

function mkState(def: Taskflow, cwd: string, args: Record<string, unknown> = {}): RunState {
	return {
		runId: `run-${Math.random().toString(36).slice(2, 8)}`,
		flowName: def.name,
		def,
		args,
		status: "running",
		phases: {},
		createdAt: Date.now(),
		updatedAt: Date.now(),
		cwd,
	};
}

function markerCommand(marker: string): string[] {
	return ["node", "-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ok')`];
}

function mkDeps(cwd: string, onPersist?: (state: RunState) => void): RuntimeDeps {
	return {
		cwd,
		agents: AGENTS,
		persist: onPersist,
		runTask: async (_cwd: string, _agents: AgentConfig[], agentName: string, task: string, _o: RunOptions): Promise<RunResult> => ({
			agent: agentName,
			task,
			exitCode: 0,
			output: "ok",
			stderr: "",
			usage: { ...emptyUsage(), output: 1 },
			stopReason: "end",
		}),
	};
}

test("terminal hooks: a completed run fires onComplete and records a durable hookReport", async () => {
	const dir = tmpDir();
	const marker = path.join(dir, "complete.marker");
	const persisted: RunState[] = [];
	const def: Taskflow = {
		name: "hooks-complete",
		phases: [{ id: "work", type: "agent", agent: "a", task: "t", final: true }],
		hooks: { onComplete: [{ type: "command", run: markerCommand(marker) }] },
	} as Taskflow;
	const state = mkState(def, dir);
	const r = await executeTaskflow(state, mkDeps(dir, (s) => persisted.push(structuredClone(s))));
	assert.equal(r.state.status, "completed");
	assert.ok(fs.existsSync(marker), "onComplete hook ran on the success path");
	assert.equal(r.state.hookReport?.event, "complete");
	assert.equal(r.state.hookReport?.dispatched, 1);
	assert.deepEqual(r.state.hookReport?.errors, []);
	assert.ok(
		persisted.some((s) => s.hookReport?.event === "complete" && s.hookReport.dispatched === 1),
		"the hook outcome reaches the persist callback (durable)",
	);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("terminal hooks: a failed phase still fires onFail with a durable hookReport", async () => {
	const dir = tmpDir();
	const marker = path.join(dir, "fail.marker");
	const persisted: RunState[] = [];
	const def: Taskflow = {
		name: "hooks-fail",
		phases: [
			{ id: "boom", type: "script", run: ["node", "-e", "process.exit(3)"] },
			{ id: "after", type: "agent", agent: "a", task: "t", dependsOn: ["boom"], final: true },
		],
		hooks: { onFail: [{ type: "command", run: markerCommand(marker), timeoutMs: 30000 }] },
	} as Taskflow;
	const state = mkState(def, dir);
	const r = await executeTaskflow(state, mkDeps(dir, (s) => persisted.push(structuredClone(s))));
	assert.equal(r.state.status, "failed");
	assert.ok(fs.existsSync(marker), "onFail hook ran on the phase-failure path");
	assert.equal(r.state.hookReport?.event, "fail");
	assert.equal(r.state.hookReport?.dispatched, 1);
	assert.ok(
		persisted.some((s) => s.hookReport?.event === "fail" && s.hookReport.dispatched === 1),
		"the hook outcome reaches the persist callback (durable)",
	);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("terminal hooks: a pre-execution failure (invalid args) still fires onFail with a durable hookReport", async () => {
	const dir = tmpDir();
	const marker = path.join(dir, "invalid.marker");
	const persisted: RunState[] = [];
	const def: Taskflow = {
		name: "hooks-invalid",
		args: { need: { type: "string" } },
		phases: [{ id: "work", type: "agent", agent: "a", task: "{args.need}", final: true }],
		hooks: { onFail: [{ type: "command", run: markerCommand(marker) }] },
	} as Taskflow;
	const state = mkState(def, dir, { need: 42 });
	const r = await executeTaskflow(state, mkDeps(dir, (s) => persisted.push(structuredClone(s))));
	assert.equal(r.state.status, "failed");
	assert.match(r.finalOutput, /invocation is invalid/);
	assert.ok(fs.existsSync(marker), "onFail hook ran on the pre-execution failure path");
	assert.equal(r.state.hookReport?.event, "fail");
	assert.equal(r.state.hookReport?.dispatched, 1);
	assert.ok(
		persisted.some((s) => s.hookReport?.event === "fail" && s.hookReport.dispatched === 1),
		"the hook outcome reaches the persist callback (durable)",
	);
	fs.rmSync(dir, { recursive: true, force: true });
});
