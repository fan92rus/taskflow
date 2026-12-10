/** Zero-cost display convention: measured zero renders, missing usage does not. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyUsage, type PhaseState, type RunState, type Taskflow } from "taskflow-core";
import { renderProgress } from "../src/render.ts";

const theme: any = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

function agentState(usage: PhaseState["usage"]): RunState {
	const def: Taskflow = { name: "zero-cost", phases: [{ id: "work", type: "agent", final: true }] };
	return {
		runId: "r",
		flowName: def.name,
		def,
		args: {},
		status: "completed",
		createdAt: 0,
		updatedAt: 2_000,
		cwd: ".",
		phases: {
			work: {
				id: "work",
				status: "done",
				agent: "executor",
				usage,
				startedAt: 0,
				endedAt: 1_000,
			},
		},
	} as RunState;
}

function phaseRows(text: string): string[] {
	return text.split("\n").filter((l) => /^    [✓◐✗⊘○⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /.test(l));
}

test("renderProgress: a done agent phase with measured zero cost shows $0.0000", () => {
	const text = renderProgress(agentState({ ...emptyUsage(), cost: 0 }), theme);
	const row = phaseRows(text)[0]!;
	assert.ok(row.includes("$0.0000"), `measured zero cost is visible: ${row}`);
});

// Direct pins on non-zero cost rendering (taskflow-02j.11 minor 2): the two
// formatCost branches (2-decimal for >= 0.01, 4-decimal below) were only
// structurally covered by surrounding render tests before.
test("renderProgress: non-zero cost renders the 2-decimal branch ($0.38)", () => {
	const text = renderProgress(agentState({ ...emptyUsage(), cost: 0.38 }), theme);
	const row = phaseRows(text)[0]!;
	assert.ok(row.includes("$0.38"), `2-decimal branch: ${row}`);
	assert.ok(!row.includes("$0.3800"), "no 4-decimal padding for >= 0.01");
});

test("renderProgress: sub-cent non-zero cost renders the 4-decimal branch ($0.0050)", () => {
	const text = renderProgress(agentState({ ...emptyUsage(), cost: 0.005 }), theme);
	const row = phaseRows(text)[0]!;
	assert.ok(row.includes("$0.0050"), `4-decimal branch: ${row}`);
});

test("renderProgress: a done agent phase without usage shows no cost", () => {
	const text = renderProgress(agentState(undefined), theme);
	const row = phaseRows(text)[0]!;
	assert.ok(!row.includes("$"), `missing usage renders no cost field: ${row}`);
});

test("renderProgress: collapsed flow summary shows $0.0000 for measured zero cost", () => {
	const def: Taskflow = { name: "zero-flow", phases: [{ id: "flow", type: "flow", use: "nested", final: true }] };
	const s = {
		runId: "run-zero",
		flowName: def.name,
		def,
		args: {},
		status: "completed",
		createdAt: 0,
		updatedAt: 5_000,
		cwd: ".",
		phases: {
			flow: {
				id: "flow",
				status: "done",
				usage: { ...emptyUsage(), cost: 0 },
				startedAt: 0,
				endedAt: 1_000,
				subProgress: { done: 1, total: 1, running: 0, failed: 0 },
				childSnapshot: [{ id: "a", status: "done" }],
			},
		},
	} as RunState;
	const row = phaseRows(renderProgress(s, theme))[0]!;
	assert.ok(row.includes("$0.0000"), `flow summary uses the same zero-cost convention: ${row}`);
	assert.ok(!/\$0\.00(?!0)/.test(row), `the old $0.00 special case is gone: ${row}`);
});

test("renderProgress: collapsed flow summary keeps an em-dash for missing usage", () => {
	const def: Taskflow = { name: "zero-flow", phases: [{ id: "flow", type: "flow", use: "nested", final: true }] };
	const s = {
		runId: "run-zero",
		flowName: def.name,
		def,
		args: {},
		status: "completed",
		createdAt: 0,
		updatedAt: 5_000,
		cwd: ".",
		phases: {
			flow: {
				id: "flow",
				status: "done",
				usage: undefined,
				startedAt: 0,
				endedAt: 1_000,
				subProgress: { done: 1, total: 1, running: 0, failed: 0 },
				childSnapshot: [{ id: "a", status: "done" }],
			},
		},
	} as RunState;
	const row = phaseRows(renderProgress(s, theme))[0]!;
	assert.ok(row.includes("—"), `missing usage still renders a dash: ${row}`);
	assert.ok(!row.includes("$0"), `missing usage renders no cost: ${row}`);
});
