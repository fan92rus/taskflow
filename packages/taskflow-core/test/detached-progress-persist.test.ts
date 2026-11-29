/**
 * A detached run must be observable while it is still in flight.
 *
 * The host TUI polls the run file; checkpoint persistence alone leaves the
 * `running` phase invisible until the phase ends. This test spawns the REAL
 * detached runner with a script-only flow (no model access) and asserts that
 * `running → done` transitions are both visible on disk before exit.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { loadRun, newRunId, saveRun, type RunState } from "../src/store.ts";
import { runEventKernel } from "../src/exec/driver.ts";
import type { Taskflow } from "../src/schema.ts";

const RUNNER = fileURLToPath(import.meta.resolve("taskflow-core/detached-runner"));

function makeCwd(): string {
	const dir = mkdtempSync(join(tmpdir(), "taskflow-detach-progress-"));
	mkdirSync(join(dir, ".pi"), { recursive: true }); // store helpers expect a project flows dir
	return dir;
}

test("detached runner: persists running phase before the run finishes", async () => {
	const cwd = makeCwd();
	const privateDir = mkdtempSync(join(tmpdir(), "taskflow-detach-"));
	const def: Taskflow = {
		name: "detach-progress",
		phases: [{ id: "work", type: "script", run: 'node -e "setTimeout(()=>{},1200)"', final: true }],
	};
	const state: RunState = {
		runId: newRunId("detach-progress"),
		flowName: def.name,
		def,
		args: {},
		status: "running",
		phases: {},
		createdAt: Date.now(),
		updatedAt: Date.now(),
		cwd,
		detached: true,
	};
	saveRun(state);

	const contextPath = join(privateDir, "context.json");
	writeFileSync(contextPath, JSON.stringify({
		runId: state.runId,
		defName: def.name,
		args: {},
		cwd,
		agents: [],
	}));

	let child: ReturnType<typeof spawn> | undefined;
	let stderr = "";
	let exited: { code: number | null } | undefined;
	try {
		child = spawn(process.execPath, ["--conditions=development", "--experimental-strip-types", RUNNER, contextPath], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
		child.once("exit", (code) => { exited = { code }; });
		let sawRunning = false;
		let sawStartedAt = false;
		let terminal: RunState | undefined;
		const deadline = Date.now() + 20_000;
		while (Date.now() < deadline) {
			await delay(60);
			const current = loadRun(cwd, state.runId);
			if (!current) continue;
			if (current.phases.work?.status === "running") {
				sawRunning = true;
				sawStartedAt = typeof current.phases.work.startedAt === "number";
			}
			if (current.status !== "running") {
				terminal = current;
				break;
			}
		}
		const diagnostic = `run=${terminal?.status ?? "running"} phases=${JSON.stringify(terminal?.phases ?? {})} exit=${exited?.code} stderr=${stderr.slice(-1200)}`;
		assert.ok(sawRunning, `run file must expose the phase as running before it completes (${diagnostic})`);
		assert.ok(sawStartedAt, "running phase must carry startedAt so the widget can show elapsed time");
		assert.ok(terminal, "detached runner must reach a terminal state");
		assert.equal(terminal!.status, "completed");
		assert.equal(terminal!.phases.work?.status, "done");
		assert.equal(typeof terminal!.phases.work?.endedAt, "number");
	} finally {
		child?.kill("SIGKILL");
		rmSync(cwd, { recursive: true, force: true });
		rmSync(privateDir, { recursive: true, force: true });
	}
});

test("event kernel: publishes a running phase before the layer commits", async () => {
	const def: Taskflow = {
		name: "kernel-progress",
		phases: [{ id: "work", type: "script", run: 'node -e "setTimeout(()=>{},50)"', final: true }],
	};
	const state: RunState = {
		runId: newRunId("kernel-progress"),
		flowName: def.name,
		def,
		args: {},
		status: "running",
		phases: {},
		createdAt: Date.now(),
		updatedAt: Date.now(),
		cwd: process.cwd(),
	};
	const seen: string[] = [];
	const observe = (s: RunState): void => { seen.push(s.phases.work?.status ?? "none"); };
	const result = await runEventKernel(state, {
		cwd: process.cwd(),
		agents: [],
		runTask: (async () => { throw new Error("script-only flow must not delegate"); }) as any,
		persist: observe,
		onProgress: observe,
	});
	assert.equal(result.ok, true);
	assert.ok(seen.includes("running"), `expected a running snapshot, got ${JSON.stringify(seen)}`);
	assert.equal(seen.at(-1), "done");
});
