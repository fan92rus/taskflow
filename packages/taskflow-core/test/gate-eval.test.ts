import assert from "node:assert/strict";
import { test } from "node:test";

import { executeTaskflow, type PhaseStateWithIteration, type RuntimeDeps } from "../src/runtime.ts";
import type { RunState } from "../src/store.ts";
import type { AgentConfig } from "../src/agents.ts";
import type { RunResult } from "../src/runner-core.ts";
import { emptyUsage } from "../src/usage.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const dummyAgent: AgentConfig = { name: "default", model: "test/model", description: "dummy", systemPrompt: "", source: "user", filePath: "none" };

function mkState(def: any, runId: string): RunState {
	return {
		runId,
		flowName: (def as any).name,
		def: def as any,
		args: {},
		status: "running",
		phases: {},
		createdAt: Date.now(),
		updatedAt: Date.now(),
		cwd: "/tmp/test-eval",
	};
}

function mockRunResult(output: string): RunResult {
	return {
		agent: "default",
		task: "",
		exitCode: 0,
		output,
		stderr: "",
		usage: emptyUsage(),
	};
}

/** Run result carrying a cost, so retry accounting assertions have real numbers. */
function mockRunResultWithCost(output: string, cost: number): RunResult {
	return { ...mockRunResult(output), usage: { ...emptyUsage(), cost } };
}

// ---------------------------------------------------------------------------
// Eval gates
// ---------------------------------------------------------------------------

test("eval gate: all evals pass → skips LLM gate", async () => {
	const def = {
		name: "eval-test",
		phases: [
			{ id: "prod", type: "agent", task: "produce PASS" },
			{
				id: "check",
				type: "gate",
				task: "should-never-run",
				dependsOn: ["prod"],
				eval: ["{steps.prod.output} contains PASS"],
			},
		],
	};
	const state: RunState = mkState(def, "eval-m1");
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			if (task.includes("should-never-run")) throw new Error("LLM gate called but eval should have passed");
			return mockRunResult(task);
		},
	};
	const result = await executeTaskflow(state, deps);
	assert.equal(result.ok, true);
	assert.equal(state.phases["check"]?.gate?.verdict, "pass");
});

test("eval gate: any eval fails → LLM gate runs", async () => {
	const def = {
		name: "eval-fail",
		phases: [
			{ id: "prod", type: "agent", task: "produce FAIL" },
			{
				id: "check",
				type: "gate",
				task: "is this good?",
				dependsOn: ["prod"],
				eval: ["{steps.prod.output} contains PASS"],
			},
		],
	};
	const state: RunState = mkState(def, "eval-fail-m1");
	let gateCalled = false;
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			if (task.includes("is this good?")) {
				gateCalled = true;
				return mockRunResult("VERDICT: BLOCK needs work");
			}
			return mockRunResult(task);
		},
	};
	const result = await executeTaskflow(state, deps);
	assert.equal(result.ok, false);
	assert.equal(gateCalled, true);
	assert.equal(state.phases["check"]?.gate?.verdict, "block");
});

test("eval gate: an unresolved `contains` ref does NOT auto-pass — LLM gate runs", async () => {
	// A typo'd / not-yet-produced ref must fail-safe: the placeholder must not
	// coincidentally satisfy (or bypass) the check and skip the safety gate.
	const def = {
		name: "eval-missing-ref",
		phases: [
			{ id: "prod", type: "agent", task: "produce PASS" },
			{
				id: "check",
				type: "gate",
				task: "is this good?",
				dependsOn: ["prod"],
				eval: ["{steps.does-not-exist.output} contains PASS"],
			},
		],
	};
	const state: RunState = mkState(def, "eval-missing-m1");
	let gateCalled = false;
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			if (task.includes("is this good?")) {
				gateCalled = true;
				return mockRunResult("VERDICT: PASS");
			}
			return mockRunResult(task);
		},
	};
	await executeTaskflow(state, deps);
	assert.equal(gateCalled, true, "a missing ref must fall through to the LLM gate, not auto-pass");
});

test("eval gate: an unparseable eval does NOT auto-pass — LLM gate runs", async () => {
	// evaluateCondition fails open (returns true) on a parse error; the gate eval
	// path must instead fail-safe and run the LLM gate.
	const def = {
		name: "eval-parse-err",
		phases: [
			{ id: "prod", type: "agent", task: "produce PASS" },
			{
				id: "check",
				type: "gate",
				task: "is this good?",
				dependsOn: ["prod"],
				eval: ["{steps.prod.output} >== broken"],
			},
		],
	};
	const state: RunState = mkState(def, "eval-parse-m1");
	let gateCalled = false;
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			if (task.includes("is this good?")) {
				gateCalled = true;
				return mockRunResult("VERDICT: PASS");
			}
			return mockRunResult(task);
		},
	};
	await executeTaskflow(state, deps);
	assert.equal(gateCalled, true, "an unparseable eval must fall through to the LLM gate, not auto-pass");
});

test("onBlock:retry — gate blocks, upstream+gate re-execute once", async () => {
	const calls: string[] = [];
	const def = {
		name: "retry-test",
		phases: [
			{ id: "prod", type: "agent", task: "produce-report" },
			{
				id: "check",
				type: "gate",
				task: "gate-task",
				dependsOn: ["prod"],
				onBlock: "retry" as const,
				retry: { max: 1 },
			},
			{ id: "final", type: "agent", task: "ship", dependsOn: ["check"], final: true },
		],
	};
	const state: RunState = mkState(def, "retry-m1");
	let gateAttempt = 0;
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			calls.push(task);
			if (task.includes("gate-task")) {
				gateAttempt++;
				return mockRunResult(gateAttempt === 1 ? "VERDICT: BLOCK needs more detail" : "VERDICT: PASS");
			}
			if (task.includes("produce-report")) {
				return mockRunResult(gateAttempt === 0 ? "v1" : "v2 (improved)");
			}
			return mockRunResult(task);
		},
	};
	const result = await executeTaskflow(state, deps);
	assert.equal(result.ok, true);
	assert.equal(state.phases["check"]?.gate?.verdict, "pass");
	assert.ok(calls.filter((t) => t.includes("gate-task")).length >= 2, "gate ran at least twice");
});

test("onBlock:retry — retried phases expose accurate live statuses for the TUI", async () => {
	const def = {
		name: "retry-ui-state",
		phases: [
			{ id: "prod", type: "agent", task: "produce-report" },
			{
				id: "check",
				type: "gate",
				task: "gate-task",
				dependsOn: ["prod"],
				onBlock: "retry" as const,
				retry: { max: 1 },
			},
			{ id: "final", type: "agent", task: "ship", dependsOn: ["check"], final: true },
		],
	};
	const state: RunState = mkState(def, "retry-ui-state-m1");
	let gateAttempt = 0;
	let sawRetryProd = false;
	let sawRetryGate = false;
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			if (task.includes("gate-task")) {
				gateAttempt++;
				if (gateAttempt === 2) {
					sawRetryGate = true;
					assert.equal(state.phases["prod"]?.status, "done", "upstream must be done before the gate re-runs");
					assert.equal(state.phases["check"]?.status, "running", "gate must be marked running on its retry attempt");
					assert.ok(!state.phases["check"]?.liveText, "stale gate liveText must be cleared before re-running");
				}
				return mockRunResult(gateAttempt === 1 ? "VERDICT: BLOCK needs work" : "VERDICT: PASS");
			}
			if (task.includes("produce-report") && gateAttempt === 1) {
				sawRetryProd = true;
				assert.equal(state.phases["prod"]?.status, "running", "retried upstream phase must be marked running");
				assert.equal(state.phases["check"]?.status, "pending", "gate must wait while upstream is retried");
				assert.ok(!state.phases["check"]?.liveText, "stale gate liveText must be cleared while upstream retries");
				return mockRunResult("v2 (improved)");
			}
			return mockRunResult(task);
		},
	};
	const result = await executeTaskflow(state, deps);
	assert.equal(result.ok, true);
	assert.equal(sawRetryProd, true, "the retried upstream phase must have been observed");
	assert.equal(sawRetryGate, true, "the retried gate must have been observed");
});

test("onBlock:retry — accounting is cumulative: usage never drops, attempts not reset, iterationUsage = last attempt only", async () => {
	// Issue fb75: the retry paths used to overwrite the phase with a fresh
	// PhaseState whose usage/attempts came only from the current run, so the
	// counter restarted and aggregateCost/overBudget undercounted spent money.
	const def = {
		name: "retry-accounting",
		phases: [
			{ id: "prod", type: "agent", task: "produce-report" },
			{
				id: "check",
				type: "gate",
				task: "gate-task",
				dependsOn: ["prod"],
				onBlock: "retry" as const,
				retry: { max: 1 },
			},
			{ id: "final", type: "agent", task: "ship", dependsOn: ["check"], final: true },
		],
	};
	const state: RunState = mkState(def, "retry-accounting-m1");
	let gateAttempt = 0;
	let midRetryAttempts: number | undefined;
	let midRetryUsageCost: number | undefined;
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			if (task.includes("gate-task")) {
				gateAttempt++;
				if (gateAttempt === 2) {
					// Attempt-start marker state: attempts stamped (1-based attempt
					// number), usage carried so the aggregate never dips mid-retry.
					midRetryAttempts = state.phases["check"]?.attempts;
					midRetryUsageCost = state.phases["check"]?.usage?.cost;
				}
				return mockRunResultWithCost(gateAttempt === 1 ? "VERDICT: BLOCK needs work" : "VERDICT: PASS", gateAttempt === 1 ? 0.03 : 0.01);
			}
			if (task.includes("produce-report")) {
				if (gateAttempt === 1) {
					// The retried upstream marker must carry its prior usage.
					assert.equal(state.phases["prod"]?.usage?.cost, 0.02, "retried upstream marker carries prior usage");
				}
				return mockRunResultWithCost(gateAttempt === 0 ? "v1" : "v2 (improved)", 0.02);
			}
			return mockRunResultWithCost(task, 0);
		},
	};
	const result = await executeTaskflow(state, deps);
	assert.equal(result.ok, true);
	assert.equal(gateAttempt, 2, "the gate must have run exactly twice (initial + 1 retry)");
	assert.equal(midRetryAttempts, 2, "attempts stamped at attempt start (1-based attempt number)");
	assert.ok((midRetryUsageCost ?? 0) >= 0.03, "the running-gate marker carries prior cumulative usage (no dip)");
	const check: PhaseStateWithIteration = state.phases["check"]!;
	assert.equal(check.usage?.cost, 0.04, "phase usage is cumulative across all attempts");
	assert.equal(check.attempts, 2, "attempts not reset by the gate retry");
	assert.equal(check.iterationUsage?.cost, 0.01, "iterationUsage is the last attempt's cost only");
	assert.ok(typeof check.iterationStartedAt === "number" && check.iterationStartedAt > 0, "iterationStartedAt stamped at attempt start");
	const prod: PhaseStateWithIteration = state.phases["prod"]!;
	assert.equal(prod.usage?.cost, 0.04, "retried upstream usage is cumulative too (0.02 + 0.02)");
	assert.equal(prod.iterationUsage?.cost, 0.02, "upstream iterationUsage is its last attempt only");
});

test("onBlock:retry — score-gate retry accounting matches the plain-gate path", async () => {
	// The contract requires BOTH gate paths to accumulate identically; a parity
	// test here keeps them from drifting apart (the reset bug lived in both).
	// The judge path is used because its task embeds the target text, so each
	// re-score builds a distinct cache key and actually re-runs.
	let genCalls = 0;
	let judgeCalls = 0;
	const def = {
		name: "score-retry-accounting",
		phases: [
			{ id: "gen", type: "agent", task: "produce attempt" },
			{
				id: "check",
				type: "gate",
				dependsOn: ["gen"],
				onBlock: "retry" as const,
				retry: { max: 1 },
				score: {
					target: "{steps.gen.output}",
					scorers: [{ type: "contains", value: "NEVER_MATCHES" }],
					judge: { task: "judge-task" },
				},
			},
		],
	};
	const state: RunState = mkState(def, "score-retry-accounting-m1");
	let midRetryAttempts: number | undefined;
	let midRetryUsageCost: number | undefined;
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			if (task.includes("judge-task")) {
				judgeCalls++;
				if (judgeCalls === 2) {
					midRetryAttempts = state.phases["check"]?.attempts;
					midRetryUsageCost = state.phases["check"]?.usage?.cost;
				}
				return mockRunResultWithCost(judgeCalls === 1 ? "VERDICT: BLOCK" : "VERDICT: PASS", judgeCalls === 1 ? 0.03 : 0.01);
			}
			genCalls++;
			return mockRunResultWithCost(genCalls >= 2 ? "revised output" : "initial output", 0.02);
		},
	};
	const result = await executeTaskflow(state, deps);
	assert.equal(result.ok, true, "gate must pass after the retry");
	assert.equal(judgeCalls, 2, "the judge must have run exactly twice (initial + 1 retry)");
	assert.equal(midRetryAttempts, 2, "score-gate stamps attempts at attempt start");
	assert.ok((midRetryUsageCost ?? 0) >= 0.03, "score-gate retry marker carries prior usage");
	const check: PhaseStateWithIteration = state.phases["check"]!;
	assert.equal(check.usage?.cost, 0.04, "score-gate usage is cumulative across attempts");
	assert.equal(check.attempts, 2, "score-gate attempts not reset by the retry");
	assert.equal(check.iterationUsage?.cost, 0.01, "score-gate iterationUsage is the last attempt only");
	const gen: PhaseStateWithIteration = state.phases["gen"]!;
	assert.equal(gen.usage?.cost, 0.04, "score-gate upstream usage is cumulative too");
});

test("onBlock:retry — final block verdict leaves no stale running/pending gate marker", async () => {
	// Issue item 4: a stale gate after retry must not look active. When the retry
	// loop exits on a final block verdict, the gate marker must be terminal.
	const def = {
		name: "retry-stale-gate",
		phases: [
			{ id: "prod", type: "agent", task: "produce-report" },
			{
				id: "check",
				type: "gate",
				task: "gate-task",
				dependsOn: ["prod"],
				onBlock: "retry" as const,
				retry: { max: 1 },
			},
		],
	};
	const state: RunState = mkState(def, "retry-stale-gate-m1");
	let gateAttempt = 0;
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			if (task.includes("gate-task")) {
				gateAttempt++;
				return mockRunResultWithCost("VERDICT: BLOCK", gateAttempt === 1 ? 0.03 : 0.01);
			}
			return mockRunResultWithCost(task, 0.02);
		},
	};
	const result = await executeTaskflow(state, deps);
	assert.equal(result.ok, false, "a final block verdict halts the run");
	assert.equal(gateAttempt, 2);
	const check = state.phases["check"]!;
	assert.notEqual(check.status, "running", "the gate must not be left running after the retry loop exits");
	assert.notEqual(check.status, "pending", "the gate must not be left waiting after the retry loop exits");
	assert.equal(check.gate?.verdict, "block");
	assert.equal(check.usage?.cost, 0.04, "cumulative usage survives the block exit");
	assert.notEqual(state.phases["prod"]?.status, "running", "the retried upstream must not be left running either");
});

test("onBlock:retry — max retries exhausted → halts", async () => {
	const def = {
		name: "retry-exhaust",
		phases: [
			{ id: "prod", type: "agent", task: "produce" },
			{
				id: "check",
				type: "gate",
				task: "gate-task",
				dependsOn: ["prod"],
				onBlock: "retry" as const,
				retry: { max: 0 },
			},
		],
	};
	const state: RunState = mkState(def, "retry-exhaust-m1");
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			if (task.includes("gate-task")) return mockRunResult("VERDICT: BLOCK");
			return mockRunResult(task);
		},
	};
	const result = await executeTaskflow(state, deps);
	assert.equal(result.ok, false);
	assert.equal(state.phases["check"]?.gate?.verdict, "block");
});

test("onBlock:retry — default is 'halt' (backward compatible)", async () => {
	const def = {
		name: "halt-default",
		phases: [
			{ id: "prod", type: "agent", task: "produce" },
			{
				id: "check",
				type: "gate",
				task: "gate-task",
				dependsOn: ["prod"],
				// onBlock omitted → defaults to "halt"
			},
		],
	};
	const state: RunState = mkState(def, "halt-default-m1");
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			if (task.includes("gate-task")) return mockRunResult("VERDICT: BLOCK");
			return mockRunResult(task);
		},
	};
	const result = await executeTaskflow(state, deps);
	assert.equal(result.ok, false);
});

// ---------------------------------------------------------------------------
// Combined: eval + onBlock:retry
// ---------------------------------------------------------------------------

test("combined: eval passes → gate skipped, retry never triggers", async () => {
	const def = {
		name: "eval-first",
		phases: [
			{ id: "prod", type: "agent", task: "produce PASS" },
			{
				id: "check",
				type: "gate",
				task: "gate-task",
				dependsOn: ["prod"],
				onBlock: "retry" as const,
				retry: { max: 1 },
				eval: ["{steps.prod.output} contains PASS"],
			},
		],
	};
	const state: RunState = mkState(def, "eval-first-m1");
	let llmGateCalled = false;
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			if (task.includes("gate-task")) {
				llmGateCalled = true;
				return mockRunResult("VERDICT: BLOCK");
			}
			return mockRunResult(task);
		},
	};
	const result = await executeTaskflow(state, deps);
	assert.equal(result.ok, true);
	assert.equal(state.phases["check"]?.gate?.verdict, "pass");
	assert.equal(llmGateCalled, false, "LLM gate never called");
});

// ---------------------------------------------------------------------------
// MAX_RETRY_DEPTH: nested gate onBlock:retry chain
// ---------------------------------------------------------------------------

test("onBlock:retry — MAX_RETRY_DEPTH caps nested re-execution at depth 3", async () => {
	// A 4-gate chain: gate3 → gate2 → gate1 → gate0 → base.
	// Each gate has onBlock:retry with max:1.
	// gate3 always returns BLOCK on first call (triggers retry).
	// gate0/1/2 return PASS on first call (main loop), BLOCK on subsequent (retry depth).
	// At _retryDepth = 3, the check `_retryDepth < MAX_RETRY_DEPTH` (3 < 3 = false)
	// blocks re-execution of base, so base runs exactly once.
	// The mutant `<=` would allow depth 3, causing base to run a second time.
	const callSeq: string[] = [];
	const gateCounters: Record<string, number> = { gate0: 0, gate1: 0, gate2: 0 };

	// gate3 blocks on its first call from the main loop.
	// gate0/1/2: first call → PASS, subsequent → BLOCK.
	let gate3Called = false;

	const def = {
		name: "retry-depth",
		phases: [
			{ id: "base", type: "agent", task: "data" },
			{
				id: "gate0",
				type: "gate",
				task: "gate0-task",
				dependsOn: ["base"],
				onBlock: "retry" as const,
				retry: { max: 1 },
			},
			{
				id: "gate1",
				type: "gate",
				task: "gate1-task",
				dependsOn: ["gate0"],
				onBlock: "retry" as const,
				retry: { max: 1 },
			},
			{
				id: "gate2",
				type: "gate",
				task: "gate2-task",
				dependsOn: ["gate1"],
				onBlock: "retry" as const,
				retry: { max: 1 },
			},
			{
				id: "gate3",
				type: "gate",
				task: "gate3-task",
				dependsOn: ["gate2"],
				onBlock: "retry" as const,
				retry: { max: 1 },
				final: true,
			},
		],
	};
	const state: RunState = mkState(def, "retry-depth-m1");
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			callSeq.push(task);
			if (task.includes("data")) {
				return mockRunResult("data");
			}
			if (task.includes("gate0-task")) {
				gateCounters.gate0++;
				return mockRunResult(gateCounters.gate0 === 1 ? "VERDICT: PASS" : "VERDICT: BLOCK");
			}
			if (task.includes("gate1-task")) {
				gateCounters.gate1++;
				return mockRunResult(gateCounters.gate1 === 1 ? "VERDICT: PASS" : "VERDICT: BLOCK");
			}
			if (task.includes("gate2-task")) {
				gateCounters.gate2++;
				return mockRunResult(gateCounters.gate2 === 1 ? "VERDICT: PASS" : "VERDICT: BLOCK");
			}
			if (task.includes("gate3-task")) {
				// Always block on first call from main loop to trigger retry chain
				if (!gate3Called) {
					gate3Called = true;
					return mockRunResult("VERDICT: BLOCK");
				}
				return mockRunResult("VERDICT: BLOCK");
			}
			return mockRunResult("ok");
		},
	};
	const result = await executeTaskflow(state, deps);

	// Count how many times "data" was called (base agent execution).
	const baseCalls = callSeq.filter((t) => t.includes("data")).length;
	assert.equal(baseCalls, 1, `base must execute exactly 1 time (depth 3 blocked re-execution), got ${baseCalls}`);

	// gate0 must have been called at least 2 times (1st from main loop, 2nd+ from retry).
	assert.ok(gateCounters.gate0 >= 2, `gate0 must be called at least 2 times, got ${gateCounters.gate0}`);

	// The run is expected to fail (gates keep blocking through retries).
	assert.equal(result.ok, false, "run must fail when gates never pass");
	assert.equal(state.phases["gate3"]?.gate?.verdict, "block");
});

test("onBlock:retry — depth 2 allowed (MAX_RETRY_DEPTH boundary positive case)", async () => {
	// A 3-gate chain: gate2 → gate1 → gate0 → base.
	// At depth 2, `_retryDepth < MAX_RETRY_DEPTH` (2 < 3 = true), so
	// re-execution IS allowed — base should run a second time.
	// This confirms the depth limit is not too restrictive.
	const callSeq: string[] = [];
	const gateCounters: Record<string, number> = { gate0: 0, gate1: 0 };
	let gate2Called = false;

	const def = {
		name: "retry-depth-2",
		phases: [
			{ id: "base", type: "agent", task: "data" },
			{
				id: "gate0",
				type: "gate",
				task: "gate0-task",
				dependsOn: ["base"],
				onBlock: "retry" as const,
				retry: { max: 1 },
			},
			{
				id: "gate1",
				type: "gate",
				task: "gate1-task",
				dependsOn: ["gate0"],
				onBlock: "retry" as const,
				retry: { max: 1 },
			},
			{
				id: "gate2",
				type: "gate",
				task: "gate2-task",
				dependsOn: ["gate1"],
				onBlock: "retry" as const,
				retry: { max: 1 },
				final: true,
			},
		],
	};
	const state: RunState = mkState(def, "retry-depth-2-m1");
	const deps: RuntimeDeps = {
		cwd: "/tmp",
		agents: [dummyAgent],
		runTask: async (_cwd, _agents, _an, task) => {
			callSeq.push(task);
			if (task.includes("data")) {
				return mockRunResult("data");
			}
			if (task.includes("gate0-task")) {
				gateCounters.gate0++;
				return mockRunResult(gateCounters.gate0 === 1 ? "VERDICT: PASS" : "VERDICT: BLOCK");
			}
			if (task.includes("gate1-task")) {
				gateCounters.gate1++;
				return mockRunResult(gateCounters.gate1 === 1 ? "VERDICT: PASS" : "VERDICT: BLOCK");
			}
			if (task.includes("gate2-task")) {
				if (!gate2Called) {
					gate2Called = true;
					return mockRunResult("VERDICT: BLOCK");
				}
				return mockRunResult("VERDICT: BLOCK");
			}
			return mockRunResult("ok");
		},
	};
	const result = await executeTaskflow(state, deps);

	const baseCalls = callSeq.filter((t) => t.includes("data")).length;
	// At depth 2, re-execution IS allowed, so base runs a second time.
	assert.ok(baseCalls >= 2, `base must execute at least 2 times (depth 2 allowed), got ${baseCalls}`);
	assert.equal(result.ok, false, "run must fail when gates never pass");
});
