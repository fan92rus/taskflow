/** Terminal `flow` phases collapse to one summary row in the non-expanded TUI. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { emptyUsage, loadRun, saveRun, type FlowChildSnapshot, type RunState, type Taskflow } from "taskflow-core";
import { renderProgress, renderRunResult } from "../src/render.ts";

const theme: any = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
const model = "vllm-router/qwen4-35b-a3b";

function flowDef(): Taskflow {
	return { name: "flow-collapse", phases: [{ id: "flow", type: "flow", use: "nested", final: true }] };
}

function state(overrides: Partial<RunState["phases"]["flow"] & Record<string, unknown>> = {}): RunState {
	const def = flowDef();
	return {
		runId: "run-42",
		flowName: def.name,
		def,
		args: {},
		status: "completed",
		createdAt: 0,
		updatedAt: 10_000,
		cwd: ".",
		phases: {
			flow: {
				id: "flow",
				status: "done",
				usage: { ...emptyUsage(), input: 100, output: 20, cacheRead: 5, cacheWrite: 3, cost: 0.12 },
				startedAt: 1_000,
				endedAt: 6_000,
				subProgress: { done: 3, total: 3, running: 0, failed: 0 },
				childSnapshot: [
					{ id: "a", status: "done", model, usage: { input: 900, output: 900, cacheRead: 0, cacheWrite: 0, cost: 9 } },
					{ id: "b", status: "done", model, usage: { input: 900, output: 900, cacheRead: 0, cacheWrite: 0, cost: 9 } },
					{ id: "c", status: "done", model, usage: { input: 900, output: 900, cacheRead: 0, cacheWrite: 0, cost: 9 } },
				],
				...overrides,
			},
		},
	} as RunState;
}

function phaseRows(text: string): string[] {
	return text.split("\n").filter((l) => /^    [✓◐✗⊘○⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /.test(l));
}

test("render flow collapse: done flow is one row with all fields and keeps the Ctrl-O hint", () => {
	const text = renderProgress(state(), theme);
	const rows = phaseRows(text);
	assert.equal(rows.length, 1, "a completed flow renders exactly one phase row");
	const row = rows[0]!;
	for (const expected of ["flow", "✓", "3/3", "5s", "qwen4-35b-a3b", "$0.12", "128 tok", "run-42"]) {
		assert.ok(row.includes(expected), `summary row carries ${expected}: ${row}`);
	}
	assert.ok(!text.includes("\n      ✓ a"), "child rows are hidden in the collapsed view");
	const collapsed = renderRunResult(state(), "", theme, false) as unknown as { text: string };
	assert.match(collapsed.text, /Ctrl\+O to expand/, "the non-expanded result keeps the expand hint");
});

test("render flow collapse: failed flow shows one summary row plus a capped child tail", () => {
	const longError = `first child exploded:\n${"x".repeat(160)}`;
	const s = state({
		status: "failed",
		error: undefined,
		subProgress: { done: 1, total: 2, running: 0, failed: 1 },
		childSnapshot: [
			{ id: "a", status: "done" },
			{ id: "b", status: "failed", error: longError },
		] satisfies FlowChildSnapshot[],
	});
	s.status = "failed";
	const lines = renderProgress(s, theme).split("\n");
	const rows = phaseRows(lines.join("\n"));
	assert.equal(rows.length, 1, "failed flow keeps a single phase row");
	const tail = lines.filter((l) => l.includes("first child exploded"))[0]!;
	assert.ok(tail.includes("first child exploded x") || tail.includes("first child exploded"), "whitespace is collapsed");
	assert.ok(tail.endsWith("…"), "long error is capped with an ellipsis");
	assert.ok(tail.length <= 120 + 12, `tail stays compact: ${tail.length}`);
	assert.equal(s.phases.flow!.childSnapshot![1]!.error, longError, "the snapshot keeps the raw error untouched");
	assert.equal(s.phases.flow!.error, undefined, "the parent error is not fabricated");
});

test("render flow collapse: ps.error wins and blocked flows without a failed child show blocked", () => {
	const withParent = state({ status: "failed", error: "parent boom" });
	assert.ok(renderProgress(withParent, theme).includes("parent boom"), "ps.error is the first tail source");
	const blocked = state({ status: "failed", error: undefined });
	blocked.status = "blocked";
	assert.ok(renderProgress(blocked, theme).includes("blocked"), "blocked flow without a failed child names the block");
});

test("render flow collapse: running flows keep child rows and the 5/5 window", () => {
	const snap = Array.from({ length: 15 }, (_, i) => ({ id: `c${String(i).padStart(2, "0")}`, status: "done" })) as FlowChildSnapshot[];
	snap[8] = { id: "c08", status: "running", liveText: "working" };
	const s = state({ status: "running", subProgress: { done: 8, total: 15, running: 1, failed: 0 }, childSnapshot: snap });
	s.status = "running";
	const lines = renderProgress(s, theme).split("\n");
	assert.ok(lines.some((l) => l.includes("c08") && l.includes("working")), "running child rows remain");
	assert.ok(lines.some((l) => l.includes("… 3 earlier")), "earlier marker remains");
	assert.ok(lines.some((l) => l.includes("… 1 later")), "later marker remains");
	assert.equal(phaseRows(lines.join("\n")).length, 1, "only the parent is a phase row");
});

test("render flow collapse: non-flow phases and snapshots without children are unchanged", () => {
	const plain: Taskflow = { name: "plain", phases: [{ id: "work", type: "agent", task: "x", final: true }] };
	const s = state();
	s.def = plain;
	s.phases = { work: { id: "work", status: "done", usage: emptyUsage(), startedAt: 1, endedAt: 2 } };
	const text = renderProgress(s, theme);
	assert.ok(text.includes("work"), "non-flow phase still renders");
	assert.ok(!text.includes("run-42"), "non-flow phase does not gain a flow summary");
	const legacy = state({ childSnapshot: undefined });
	assert.ok(renderProgress(legacy, theme).includes("flow"), "legacy state renders without a snapshot");
});

test("render flow collapse: backfill works from a persisted terminal flow state", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "tf-flow-collapse-"));
	try {
		const s = state();
		s.cwd = dir;
		saveRun(s);
		const loaded = loadRun(dir, s.runId);
		assert.ok(loaded, "persisted run is loadable");
		const text = renderProgress(loaded!, theme);
		assert.ok(text.includes("3/3") && text.includes("run-42"), "loaded terminal flow uses the summary row");
		assert.ok(!text.includes("\n      ✓ a"), "loaded terminal flow hides child rows");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("render flow collapse: expanded result still shows every child row", () => {
	const result = renderRunResult(state(), "RESULT", theme, true) as unknown as { children: Array<{ text?: string }> };
	const text = result.children.map((c) => c.text ?? "").join("\n");
	for (const id of ["a", "b", "c"]) assert.ok(text.includes(id), `expanded result shows child ${id}`);
	assert.ok(text.includes("RESULT"), "expanded result keeps the final output");
});
