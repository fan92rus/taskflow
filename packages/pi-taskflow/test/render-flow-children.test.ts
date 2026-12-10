import assert from "node:assert/strict";
import { test } from "node:test";
import { renderProgress } from "../src/render.ts";
import { emptyUsage } from "taskflow-core";
import type { Taskflow } from "taskflow-core";
import type { FlowChildSnapshot, PhaseState, RunState } from "taskflow-core";

const theme: any = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

function mkState(childSnapshot?: FlowChildSnapshot[]): RunState {
	const def: Taskflow = { name: "x", phases: [{ id: "flow", type: "flow", use: "nested", final: true }] };
	const flow: PhaseState = {
		id: "flow",
		status: "running",
		usage: emptyUsage(),
		subProgress: { done: 0, total: childSnapshot?.length ?? 0, running: 0, failed: 0 },
		...(childSnapshot ? { childSnapshot } : {}),
	};
	return {
		runId: "r",
		flowName: "x",
		def,
		args: {},
		status: "running",
		phases: { flow },
		createdAt: 0,
		updatedAt: 0,
		cwd: ".",
	};
}

function child(
	id: string,
	status: FlowChildSnapshot["status"] = "done",
	liveText?: string,
	extra: Partial<FlowChildSnapshot> = {},
): FlowChildSnapshot {
	return { id, status, ...(liveText ? { liveText } : {}), ...extra };
}

function rowIds(lines: string[]): string[] {
	return lines
		.filter((l) => /^      [✓◐✗⊘○⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /.test(l))
		.map((l) => l.replace(/^      \S+ /, "").trim().split(/\s{2,}/)[0]!);
}

test("renderProgress: a small flow renders every child row", () => {
	const snap = [child("plan"), child("work", "running", "↳ running npm test"), child("gates")];
	const lines = renderProgress(mkState(snap), theme).split("\n");
	assert.deepEqual(rowIds(lines), ["plan", "work", "gates"]);
	assert.ok(lines.some((l) => l.includes("↳ running npm test")));
	assert.ok(!lines.some((l) => l.includes("earlier") || l.includes("later")));
});

test("renderProgress: 15 children with running index 8 show a 5/5 window with markers", () => {
	const snap = Array.from({ length: 15 }, (_, i) => child(`c${String(i).padStart(2, "0")}`));
	snap[8] = { ...snap[8]!, status: "running" };
	const lines = renderProgress(mkState(snap), theme).split("\n");
	const ids = rowIds(lines);
	assert.deepEqual(ids, [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((i) => `c${String(i).padStart(2, "0")}`));
	assert.ok(lines.some((l) => l.includes("… 3 earlier")));
	assert.ok(lines.some((l) => l.includes("… 1 later")));
	assert.ok(!lines.some((l) => l.includes("c00") || l.includes("c14")));
});

test("renderProgress: running index 0 keeps the first 11 rows and shows a later marker", () => {
	const snap = Array.from({ length: 15 }, (_, i) => child(`c${String(i).padStart(2, "0")}`));
	snap[0] = { ...snap[0]!, status: "running" };
	const lines = renderProgress(mkState(snap), theme).split("\n");
	assert.deepEqual(rowIds(lines), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => `c${String(i).padStart(2, "0")}`));
	assert.ok(lines.some((l) => l.includes("… 4 later")));
	assert.ok(!lines.some((l) => l.includes("earlier")));
});

test("renderProgress: without a running child the last child is the focus", () => {
	const snap = Array.from({ length: 15 }, (_, i) => child(`c${String(i).padStart(2, "0")}`));
	const lines = renderProgress(mkState(snap), theme).split("\n");
	assert.deepEqual(rowIds(lines), [9, 10, 11, 12, 13, 14].map((i) => `c${String(i).padStart(2, "0")}`));
	assert.ok(lines.some((l) => l.includes("… 9 earlier")));
	assert.ok(!lines.some((l) => l.includes("later")));
});

test("renderProgress: no childSnapshot renders exactly as before", () => {
	const withSnapshot = renderProgress(mkState([child("secret-child", "done", "secret live text")]), theme);
	const without = renderProgress(mkState(undefined), theme);
	assert.ok(withSnapshot.includes("secret-child"));
	assert.ok(!without.includes("secret-child"), "absent snapshot draws no child rows");
	assert.ok(!without.includes("earlier") && !without.includes("later"), "absent snapshot draws no markers");
	assert.ok(!without.includes("↳"), "absent snapshot does not change the parent row");
});

test("renderProgress: a flow with children shows child live text without a duplicate parent line", () => {
	const s = mkState([child("plan", "done"), child("work", "running", "running npm test")]);
	s.phases.flow!.liveText = "running npm test";
	const lines = renderProgress(s, theme).split("\n");
	assert.ok(lines.some((l) => l.includes("work") && l.includes("running npm test")), "nested row carries the stage and its live text");
	assert.ok(!lines.some((l) => l.includes("› running npm test")), "parent live line is suppressed when children are shown");
});

test("renderProgress: child rows show short model and accumulated cost", () => {
	const snap = [child("work", "running", undefined, {
		model: "vllm-router/qwen4-35b-a3b",
		usage: { input: 1200, output: 300, cacheRead: 40, cacheWrite: 5, cost: 0.38 },
	})];
	const lines = renderProgress(mkState(snap), theme).split("\n");
	const row = lines.find((l) => l.includes("work"))!;
	assert.match(row, /qwen4-35b-a3b/, "model is clipped to the last segment");
	assert.match(row, /\$0\.38/, "accumulated child cost is visible");
	assert.doesNotMatch(row, /vllm-router\//, "full provider prefix is not rendered");
});

test("renderProgress: flow header cost is not double counted from the child snapshot", () => {
	const snap = Array.from({ length: 6 }, (_, i) => child(`c${i}`, "done", undefined, {
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.38 },
	}));
	const s = mkState(snap);
	s.phases.flow!.usage = { ...emptyUsage(), cost: 0.38 };
	const header = renderProgress(s, theme).split("\n")[0]!;
	assert.match(header, /\$0\.38/, "header shows the aggregated flow usage once");
	assert.doesNotMatch(header, /\$2\./, "snapshot usage is never summed into the header a second time");
});
