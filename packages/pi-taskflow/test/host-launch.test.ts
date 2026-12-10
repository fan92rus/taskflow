import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { listFlows, saveFlow, type Taskflow } from "taskflow-core";
import { createTaskflowHost } from "../src/host.ts";

function fixture(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "taskflow-host-launch-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
	return { cwd, host: createTaskflowHost({ on() {} } as never, { cwd }) };
}

function scriptFlow(name: string): Taskflow {
	return {
		name,
		args: { value: { type: "string", required: true } },
		phases: [{ id: "print", type: "script", run: [process.execPath, "-e", "console.log(process.argv[1])", "{args.value}"], final: true }],
	};
}

type Host = ReturnType<typeof createTaskflowHost>;

async function terminal(host: Host, runId: string) {
	const deadline = Date.now() + 12_000;
	while (Date.now() < deadline) {
		const state = host.status(runId);
		assert.ok(state, "launch must persist a run before returning");
		if (state.status !== "running") return state;
		await delay(30);
	}
	assert.fail(`run ${runId} did not reach a terminal state`);
}

for (const source of ["saved", "inline", "defineFile"] as const) {
	test(`host launch: runs a definition from ${source} to completion`, { timeout: 15_000 }, async (t) => {
		const { cwd, host } = fixture(t);
		const define = scriptFlow(`host-launch-${source.toLowerCase()}`);
		let sourceFile: string | undefined;
		let request: Parameters<Host["launch"]>[0];
		if (source === "saved") {
			({ filePath: sourceFile } = saveFlow(cwd, define));
			request = { flow: define.name };
		} else if (source === "defineFile") {
			sourceFile = join(cwd, "draft.json");
			writeFileSync(sourceFile, JSON.stringify(define));
			request = { defineFile: "draft.json" };
		} else {
			request = { define };
		}

		const value = `launch-${source}`;
		const { runId, state, child } = await host.launch({ ...request, args: { value }, ownership: "detached" });
		child.ref();
		// The runner can still be deleting its control files after saving terminal state.
		const closed = once(child, "close", { signal: AbortSignal.timeout(12_000) });
		const [result] = await Promise.all([terminal(host, runId), closed]);

		assert.equal(state.runId, runId);
		assert.equal(state.detached, true);
		assert.ok(child.pid);
		assert.equal(state.pid, child.pid);
		if (sourceFile) {
			assert.ok(state.flowSourceFile);
			assert.equal(relative(realpathSync(sourceFile), realpathSync(state.flowSourceFile)), "");
		} else assert.equal(state.flowSourceFile, undefined);
		assert.equal(result.status, "completed", JSON.stringify(result.phases));
		assert.equal(result.phases.print?.status, "done");
		assert.equal(result.phases.print?.output?.trim(), value);
		assert.equal(listFlows(cwd).some((flow) => flow.name === define.name), source === "saved");
	});
}

function nestedScriptFlow(defTrusted?: boolean): Taskflow {
	return {
		name: "host-launch-nested",
		phases: [{
			id: "nested", type: "flow", def: scriptFlow("host-launch-nested-script"),
			...(defTrusted === undefined ? {} : { defTrusted }),
			with: { value: "output from nested script" }, final: true,
		}],
	};
}

test("host launch: runs a trusted inline sub-flow without saving either definition", { timeout: 15_000 }, async (t) => {
	const { cwd, host } = fixture(t);
	const { runId, child } = await host.launch({ define: nestedScriptFlow(true) });
	const closed = once(child, "close", { signal: AbortSignal.timeout(12_000) });
	const [result] = await Promise.all([terminal(host, runId), closed]);

	assert.equal(result.status, "completed", JSON.stringify(result.phases));
	assert.equal(result.phases.nested?.status, "done");
	assert.equal(result.phases.nested?.output?.trim(), "output from nested script");
	assert.deepEqual(readdirSync(join(cwd, ".pi", "taskflows")).filter((entry) => entry.endsWith(".json") || entry === "flows"), []);
});

test("host launch: rejects an inline sub-flow with a script unless explicitly trusted", async (t) => {
	const { host } = fixture(t);
	host.start = () => assert.fail("invalid nested definitions must not spawn");
	for (const defTrusted of [undefined, false]) {
		await assert.rejects(host.launch({ define: nestedScriptFlow(defTrusted) }),
			/Invalid taskflow:[\s\S]*nested[\s\S]*'script' phases .*not allowed in generated flows/);
	}
	assert.deepEqual(host.list(), []);
});

function strictFlowUseParent(use: string): Taskflow {
	return {
		name: `host-launch-flow-use-parent-${use}`,
		strictInterpolation: true,
		phases: [
			{ id: "child", type: "flow", use },
			{ id: "final", type: "script", run: "true", final: true, dependsOn: ["child"] },
		],
	};
}

function harmlessChild(): ReturnType<typeof spawn> {
	return spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
}

test("host launch: accepts a strict inline parent whose saved flow{use} child exists", async (t) => {
	const { cwd, host } = fixture(t);
	saveFlow(cwd, {
		name: "host-launch-flow-use-child",
		phases: [{ id: "work", type: "script", run: "true", final: true }],
	});
	const child = harmlessChild();
	host.start = () => child;
	try {
		const { runId, state } = await host.launch({ define: strictFlowUseParent("host-launch-flow-use-child") });
		assert.ok(runId);
		assert.equal(state.flowName, "host-launch-flow-use-parent-host-launch-flow-use-child");
	} finally {
		child.kill();
	}
});

test("host launch: still rejects a strict inline parent whose flow{use} child is absent", async (t) => {
	const { host } = fixture(t);
	host.start = () => assert.fail("invalid requests must not spawn");
	await assert.rejects(host.launch({ define: strictFlowUseParent("host-launch-never-saved-child") }),
		/Strict interpolation|cannot be resolved statically/);
});

test("host launch: resolving a stored child still hard-fails a real confidentiality violation", async (t) => {
	const { cwd, host } = fixture(t);
	saveFlow(cwd, {
		name: "host-launch-public-child",
		phases: [{
			id: "publish", type: "agent", agent: "executor", task: "publish", final: true,
			effects: [{
				id: "report", kind: "fs.write",
				target: { kind: "path", path: { workspace: "project", subpath: { literalPath: "leak.txt" }, intent: "create-file" } },
				confidentiality: "public", integrity: "project",
			}],
		}],
	});
	host.start = () => assert.fail("invalid requests must not spawn");
	await assert.rejects(host.launch({ define: {
		name: "host-launch-label-parent",
		strictInterpolation: true,
		phases: [
			{
				id: "read-secret", type: "agent", agent: "executor", task: "read",
				effects: [{ id: "secret-input", kind: "secret.read", target: { kind: "secret", secret: { secretId: "api-key" } } }],
			},
			{ id: "child", type: "flow", use: "host-launch-public-child", dependsOn: ["read-secret"], final: true },
		],
	} }), /confidentiality-flow-violation|secret-input/);
});

test("host launch: rejects unknown flows, invalid definitions and invalid arguments before spawning", async (t) => {
	const { host } = fixture(t);
	host.start = () => assert.fail("invalid requests must not spawn");
	await assert.rejects(host.launch({ flow: "host-launch-missing" }), /Saved flow 'host-launch-missing'/);
	await assert.rejects(host.launch({ define: "invalid json" }), /not a JSON object/);
	await assert.rejects(host.launch({ define: scriptFlow("host-launch-bad-args"), args: { value: 123 } }), /Invalid taskflow:[\s\S]*value/);
	assert.deepEqual(host.list(), []);
});

test("host launch: rejects a spawn error and records it durably", async (t) => {
	const { cwd, host } = fixture(t);
	host.start = () => spawn(join(cwd, "missing-node-executable"));
	await assert.rejects(host.launch({ define: scriptFlow("host-launch-spawn-error"), args: { value: "unused" } }), /Failed to start detached taskflow:.*ENOENT/);
	const [run] = host.list();
	assert.ok(run);
	assert.equal(run.status, "failed");
	assert.match(host.status(run.runId)?.phases.__detach__?.error ?? "", /Failed to launch detached runner:.*ENOENT/);
});

test("host launch: records an early runner exit as a durable failure", async (t) => {
	const { host } = fixture(t);
	host.start = () => spawn(process.execPath, ["-e", "process.exit(7)"], { stdio: "ignore", windowsHide: true });
	const { runId } = await host.launch({ define: scriptFlow("host-launch-crash"), args: { value: "unused" } });
	const result = await terminal(host, runId);
	assert.equal(result.status, "failed");
	assert.match(result.phases.__detach__?.error ?? "", /exited with code 7 before completing/);
});

function inlineSubflowUseParent(use: string): Taskflow {
	return {
		name: `host-launch-inline-subflow-parent-${use}`,
		strictInterpolation: true,
		phases: [
			{
				id: "inner", type: "flow",
				def: {
					name: "inner-inline",
					strictInterpolation: true,
					phases: [{ id: "child", type: "flow", use }],
				},
				final: true,
			},
		],
	};
}

test("host launch: an inline sub-flow resolves a stored flow{use} child from the store", async (t) => {
	const { cwd, host } = fixture(t);
	saveFlow(cwd, {
		name: "host-launch-inline-child",
		phases: [{ id: "work", type: "script", run: "true", final: true }],
	});
	const child = harmlessChild();
	host.start = () => child;
	try {
		const { runId, state } = await host.launch({ define: inlineSubflowUseParent("host-launch-inline-child") });
		assert.ok(runId);
		assert.equal(state.flowName, "host-launch-inline-subflow-parent-host-launch-inline-child");
	} finally {
		child.kill();
	}
});

test("host launch: an inline sub-flow still fails closed when its flow{use} child is absent", async (t) => {
	const { host } = fixture(t);
	host.start = () => assert.fail("invalid requests must not spawn");
	// Conjunction, not a disjunction (taskflow-02j.15): the fail-closed message
	// must carry the wrapper, the strict-interpolation promotion AND the child
	// name — an unrelated failure cannot satisfy all three.
	await assert.rejects(host.launch({ define: inlineSubflowUseParent("host-launch-inline-never-saved") }),
		(error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			assert.ok(message.includes("Invalid taskflow"), `fail-closed wrapper present: ${message}`);
			assert.ok(/Strict interpolation|cannot be resolved statically/.test(message),
				`strict-interpolation promotion present: ${message}`);
			assert.ok(message.includes("host-launch-inline-never-saved"), `the absent child is named: ${message}`);
			return true;
		});
});
