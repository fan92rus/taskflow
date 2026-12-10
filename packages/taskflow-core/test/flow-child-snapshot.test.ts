/** Display-only child snapshot for a `flow` phase: populated from the existing
 *  nested progress path, never from child outputs. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentConfig } from "../src/agents.ts";
import type { RunResult } from "../src/runner-core.ts";
import { executeTaskflow, type RuntimeDeps } from "../src/runtime.ts";
import { buildFlowChildSnapshot } from "../src/runtime/phases/flow-snapshot.ts";
import type { Taskflow } from "../src/schema.ts";
import type { FlowChildSnapshot, RunState } from "../src/store.ts";
import { emptyUsage } from "../src/usage.ts";

const AGENTS: AgentConfig[] = [
	{ name: "a", description: "test agent", systemPrompt: "", source: "user", filePath: "" },
];

function mkState(def: Taskflow): RunState {
	return {
		runId: "snapshot-run",
		flowName: def.name,
		def,
		args: {},
		status: "running",
		phases: {},
		createdAt: 0,
		updatedAt: 0,
		cwd: "/tmp",
	};
}

test("flow child snapshot: progress path exposes def-ordered children without outputs", async () => {
	const childDef: Taskflow = {
		name: "children",
		phases: [
			{ id: "first", type: "agent", agent: "a", task: "one" },
			{ id: "second", type: "agent", agent: "a", task: "two", dependsOn: ["first"], final: true },
		],
	};
	const parent: Taskflow = {
		name: "parent",
		phases: [{ id: "flow", type: "flow", use: "children", final: true }],
	};
	const progress: FlowChildSnapshot[][] = [];
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: AGENTS,
		loadFlow: (name) => (name === "children" ? childDef : undefined),
		persist: () => {},
		onProgress: (state) => {
			const snap = state.phases.flow?.childSnapshot;
			if (snap) progress.push(snap);
		},
		runTask: async (_cwd, _agents, agentName, task, opts): Promise<RunResult> => {
			// A long, multi-line activity tick: the snapshot must collapse and cap it.
			opts.onLive?.({
				text: `  alpha\nbeta   ${"z".repeat(120)}`,
				usage: { ...emptyUsage(), input: 100, output: 20, cacheRead: 3, cacheWrite: 4, cost: 0.05 },
				model: "vllm-router/qwen4-35b-a3b",
			});
			return {
				agent: agentName,
				task,
				exitCode: 0,
				output: `SECRET_OUTPUT_FROM_${agentName}`,
				stderr: "",
				usage: { ...emptyUsage(), input: 100, output: 10, cacheRead: 3, cacheWrite: 4, turns: 1, cost: 0.12 },
				model: "vllm-router/qwen4-35b-a3b",
				stopReason: "end",
			};
		},
	};

	const res = await executeTaskflow(mkState(parent), deps);
	assert.equal(res.ok, true, "flow should complete");
	assert.ok(progress.length > 0, "at least one live progress tick with a snapshot");
	const final = res.state.phases.flow?.childSnapshot;
	assert.ok(final, "terminal flow phase keeps the display snapshot");
	assert.deepEqual(
		final.map((c) => c.id),
		["first", "second"],
		"children stay in definition order",
	);
	for (const child of [...final, ...progress.flat()]) {
		assert.deepEqual(
			Object.keys(child).filter((k) => /output|json/i.test(k)),
			[],
			"snapshot has no output/json fields",
		);
		if (child.liveText !== undefined) {
			assert.ok(child.liveText.length <= 80, `liveText <= 80 chars: ${child.liveText.length}`);
			assert.ok(!/[\n\r]/.test(child.liveText), "liveText is a single line");
		}
	}
	assert.ok(
		!JSON.stringify([...final, ...progress.flat()]).includes("SECRET_OUTPUT"),
		"no child output leaked into the snapshot",
	);
	const seenLive = progress.flat().find((c) => c.liveText !== undefined);
	assert.ok(seenLive?.liveText?.startsWith("alpha beta"), "liveText whitespace collapsed");

	const liveWithMeta = progress.flat().find((c) => c.usage?.cost === 0.05);
	assert.equal(liveWithMeta?.model, "vllm-router/qwen4-35b-a3b", "live child model is display-only telemetry");
	assert.deepEqual(
		liveWithMeta?.usage,
		{ input: 100, output: 20, cacheRead: 3, cacheWrite: 4, cost: 0.05 },
		"live child usage carries the display cost/token fields",
	);
	const finished = final.find((c) => c.id === "first");
	assert.equal(finished?.model, "vllm-router/qwen4-35b-a3b", "terminal child keeps its model");
	assert.deepEqual(
		finished?.usage,
		{ input: 100, output: 10, cacheRead: 3, cacheWrite: 4, cost: 0.12 },
		"terminal child keeps accumulated display usage",
	);
	for (const child of [...final, ...progress.flat()]) {
		if (!child.usage) continue;
		assert.deepEqual(Object.keys(child.usage).sort(), ["cacheRead", "cacheWrite", "cost", "input", "output"]);
	}
});

test("flow child snapshot: a failed child exposes a capped flat error, never output", () => {
	const longError = `boom:\n${'x'.repeat(200)}`;
	const rows = buildFlowChildSnapshot(
		{ phases: [{ id: 'bad', type: 'agent', task: 'x' }] as unknown as Taskflow['phases'] },
		{
			bad: {
				id: 'bad',
				status: 'failed',
				error: longError,
				output: 'SECRET_OUTPUT_SHOULD_NOT_BE_IN_SNAPSHOT',
				json: { secret: true },
			},
		},
	);
	assert.equal(rows.length, 1);
	assert.equal(rows[0]!.error, `boom: ${'x'.repeat(113)}…`);
	assert.ok(rows[0]!.error!.length <= 120, 'child error tail is display-capped');
	assert.ok(!rows[0]!.error!.includes('\n'), 'child error tail is a single line');
	assert.ok(!JSON.stringify(rows).includes('SECRET_OUTPUT'), 'no output in the snapshot');
	assert.ok(!JSON.stringify(rows).includes('secret'), 'no json payload in the snapshot');
	assert.ok(!('output' in rows[0]!) && !('json' in rows[0]!), 'snapshot has no output/json fields');
});

test("flow child snapshot: existing phase states without the field are unaffected", async () => {
	const def: Taskflow = {
		name: "parent",
		phases: [{ id: "flow", type: "flow", use: "children", final: true }],
	};
	const childDef: Taskflow = {
		name: "children",
		phases: [{ id: "only", type: "agent", agent: "a", task: "one", final: true }],
	};
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: AGENTS,
		loadFlow: (name) => (name === "children" ? childDef : undefined),
		persist: () => {},
		runTask: async (_cwd, _agents, agentName, task): Promise<RunResult> => ({
			agent: agentName,
			task,
			exitCode: 0,
			output: "ok",
			stderr: "",
			usage: emptyUsage(),
			stopReason: "end",
		}),
	};
	// A consumer reading an old state file sees `undefined`, never a thrown error.
	const oldState = mkState(def);
	oldState.phases.flow = { id: "flow", status: "done", subProgress: { done: 1, total: 1, running: 0, failed: 0 } };
	assert.equal(oldState.phases.flow.childSnapshot, undefined);
	const res = await executeTaskflow(mkState(def), deps);
	assert.equal(res.ok, true);
	assert.equal(res.state.phases.flow?.childSnapshot?.length, 1);
});

test("flow child snapshot: a nested flow child projects its own childSnapshot as children", () => {
	const childState = {
		id: "mid",
		status: "running" as const,
		output: "SECRET_MID_OUTPUT",
		liveText: "mid live",
		// The nested childSnapshot is itself built by buildFlowChildSnapshot in a
		// real run, so it never carries output/json — mirror that shape here.
		childSnapshot: [
			{ id: "g1", status: "done" as const, liveText: "g1 live" },
			{ id: "g2", status: "running" as const },
		],
	};
	const rows = buildFlowChildSnapshot(
		{ phases: [{ id: "mid", type: "flow" }] as unknown as Taskflow["phases"] },
		{ mid: childState },
	);
	assert.equal(rows.length, 1);
	assert.equal(rows[0]!.children?.length, 2, "the nested child's own snapshot is projected as children");
	assert.deepEqual(rows[0]!.children!.map((c) => c.id), ["g1", "g2"]);
	assert.equal(rows[0]!.children![0]!.liveText, "g1 live");
	assert.ok(!JSON.stringify(rows).includes("SECRET"), "no output leaks at the nested level");
	assert.ok(!("output" in rows[0]!.children![0]!) && !("json" in rows[0]!.children![0]!), "nested children carry no output/json fields");
});

test("flow child snapshot: a child without a nested snapshot has no children field", () => {
	const rows = buildFlowChildSnapshot(
		{ phases: [{ id: "plain", type: "agent" }] as unknown as Taskflow["phases"] },
		{ plain: { id: "plain", status: "done" } },
	);
	assert.equal(rows[0]!.children, undefined, "legacy flat rows stay unaffected");
});

test("flow child snapshot: the nested children projection is isolated from later source mutation", () => {
	// taskflow-m3a.1 minor: the projection must be a defensive copy, so a future
	// writer mutating childSnapshot rows after projection cannot corrupt the
	// display snapshot.
	const childState = {
		id: "mid",
		status: "running" as const,
		childSnapshot: [{ id: "g1", status: "running" as const, liveText: "first" }],
	};
	const rows = buildFlowChildSnapshot(
		{ phases: [{ id: "mid", type: "flow" }] as unknown as Taskflow["phases"] },
		{ mid: childState },
	);
	childState.childSnapshot[0]!.liveText = "mutated";
	assert.equal(rows[0]!.children![0]!.liveText, "first", "projection keeps the projected value");
	assert.equal(rows[0]!.children![0]!.status, "running", "projection keeps the projected status");
});
