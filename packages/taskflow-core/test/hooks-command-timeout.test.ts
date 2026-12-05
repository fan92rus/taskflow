// pi-agile-y0x.5 — command hooks honor an optional timeoutMs (default 30_000, rule 100–60000).
// The campaign's terminal onFail cleanup hook needs 60 s: a Windows AV/file-lock stall killed
// the cleanup mid-removal at the old hardcoded 30 s and leaked a locked worktree + branch.
// These tests pin the default, the override, and the out-of-range rejection.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	DEFAULT_COMMAND_TIMEOUT_MS,
	dispatchHooks,
	validateFlowHooks,
} from "../src/hooks.ts";
import { validateTaskflow } from "../src/schema.ts";
import { emptyUsage } from "../src/usage.ts";
import type { RunState } from "../src/store.ts";

function failedState(cwd: string): RunState {
	return {
		runId: "run_test_hook_timeout",
		flowName: "hook-timeout",
		def: {
			name: "hook-timeout",
			phases: [{ id: "s", type: "script", run: "true", final: true }],
		} as RunState["def"],
		args: {},
		status: "failed",
		phases: {
			s: { id: "s", status: "done", usage: emptyUsage() },
		},
		createdAt: Date.now(),
		updatedAt: Date.now(),
		cwd,
	};
}

const sleepArgv = (ms: number) => [process.execPath, "-e", `setTimeout(() => {}, ${ms})`];

// The killed child's cwd keeps the directory locked on Windows for a few hundred ms (EBUSY),
// and fs.rmSync's maxRetries does not cover EBUSY: retry manually (measured: clears in ~250 ms).
async function rmTree(dir: string): Promise<void> {
	for (let attempt = 0; ; attempt += 1) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
			return;
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if ((code !== "EBUSY" && code !== "EPERM") || attempt >= 40) throw e;
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	}
}

test("command hook timeoutMs follows the same 100-60000 rule as webhook", () => {
	const errorsFor = (timeoutMs: unknown) =>
		validateFlowHooks({ onFail: [{ type: "command", run: ["true"], timeoutMs }] });
	assert.deepEqual(errorsFor(undefined), []);
	assert.deepEqual(errorsFor(100), []);
	assert.deepEqual(errorsFor(60_000), []);
	for (const bad of [120_000, 50, 0, "60000", null]) {
		assert.match(errorsFor(bad).join("; "), /timeoutMs must be 100–60000/, `timeoutMs=${JSON.stringify(bad)} must be rejected`);
	}
});

test("schema validation mirrors the command timeoutMs rule", () => {
	const def = (timeoutMs: unknown) => ({
		name: "hook-timeout",
		phases: [{ id: "s", type: "script", run: "true", final: true }],
		hooks: { onFail: [{ type: "command", run: ["true"], timeoutMs }] },
	});
	const good = validateTaskflow(def(60_000));
	assert.equal(good.ok, true, good.errors.join("; "));
	const bad = validateTaskflow(def(120_000));
	assert.equal(bad.ok, false);
	assert.ok(bad.errors.some((e) => /timeoutMs must be 100–60000/.test(e)), bad.errors.join("; "));
});

test("command hook honors the timeoutMs override", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-hook-cmd-timeout-"));
	try {
		const started = Date.now();
		const r = await dispatchHooks(failedState(dir), {
			cwd: dir,
			hooks: { onFail: [{ type: "command", run: sleepArgv(5_000), timeoutMs: 100 }] },
		});
		const elapsed = Date.now() - started;
		assert.equal(r.dispatched, 0);
		assert.equal(r.errors.length, 1);
		assert.match(r.errors[0], /hook command timeout/);
		assert.ok(elapsed < 10_000, `the override must fire near 100 ms, took ${elapsed} ms`);
	} finally {
		await rmTree(dir);
	}
});

test("command hook without timeoutMs succeeds when the command exits fast", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-hook-cmd-ok-"));
	try {
		const r = await dispatchHooks(failedState(dir), {
			cwd: dir,
			hooks: { onFail: [{ type: "command", run: [process.execPath, "-e", "process.exit(0)"] }] },
		});
		assert.equal(r.dispatched, 1);
		assert.equal(r.errors.length, 0);
	} finally {
		await rmTree(dir);
	}
});

test("command hook default timeout is 30_000 ms", async () => {
	assert.equal(DEFAULT_COMMAND_TIMEOUT_MS, 30_000);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-hook-cmd-default-"));
	try {
		// The sleeper outlives the 30 s default but not a larger one: if the default ever grew
		// past 33 s the command would exit 0 (no error), and a smaller default would kill it
		// earlier than the 29 s floor below.
		const started = Date.now();
		const r = await dispatchHooks(failedState(dir), {
			cwd: dir,
			hooks: { onFail: [{ type: "command", run: sleepArgv(33_000) }] },
		});
		const elapsed = Date.now() - started;
		assert.equal(r.dispatched, 0);
		assert.equal(r.errors.length, 1);
		assert.match(r.errors[0], /hook command timeout/);
		assert.ok(elapsed >= 29_000, `the default kill must not fire before ~30 s (took ${elapsed} ms)`);
	} finally {
		await rmTree(dir);
	}
});
