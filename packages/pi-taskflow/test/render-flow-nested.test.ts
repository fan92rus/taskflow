/** Nested flow rows in the detached widget: grandchild rows render recursively
 *  (taskflow-m3a). Terminal flow children stay collapsed (6759789 preserved);
 *  the display window applies at every level. */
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
	extra: Partial<FlowChildSnapshot> = {},
): FlowChildSnapshot {
	return { id, status, ...extra };
}

test("renderProgress: a running flow child expands its children as deeper-indented rows", () => {
	const snap = [child("focus", "running", {
		children: [child("g1", "done"), child("g2", "running", { liveText: "g2 live" })],
	})];
	const lines = renderProgress(mkState(snap), theme).split("\n");
	const focusLine = lines.find((l) => /\bfocus\b/.test(l));
	assert.ok(focusLine, "the child row renders");
	const g1Line = lines.find((l) => /\bg1\b/.test(l));
	assert.ok(g1Line, "the grandchild row renders");
	const indentOf = (l: string) => (l.match(/^ +/) ?? [""])[0].length;
	assert.ok(indentOf(g1Line!) > indentOf(focusLine!),
		"grandchild rows are indented deeper than their parent child row");
	assert.ok(lines.some((l) => l.includes("g2 live")), "grandchild live text renders");
});

test("renderProgress: a terminal flow child stays collapsed and never expands its children", () => {
	const snap = [child("focus", "done", {
		children: [child("g1", "done"), child("g2", "failed")],
	})];
	const lines = renderProgress(mkState(snap), theme).split("\n");
	assert.ok(lines.some((l) => l.includes("focus")), "the terminal child row still renders");
	assert.ok(!lines.some((l) => /\bg1\b/.test(l)), "a done child does not expand its grandchildren");
	assert.ok(!lines.some((l) => /\bg2\b/.test(l)), "a failed child does not expand its grandchildren");
});

test("renderProgress: the nested level applies the same display window", () => {
	const many = Array.from({ length: 15 }, (_, i) => child(`g${String(i).padStart(2, "0")}`));
	const snap = [child("focus", "running", { children: many })];
	const lines = renderProgress(mkState(snap), theme).split("\n");
	assert.ok(lines.some((l) => l.includes("… 9 earlier")), "the nested level shows the earlier marker");
	assert.ok(!lines.some((l) => l.includes("g00")), "rows outside the nested window are dropped");
	assert.ok(lines.some((l) => l.includes("g14")), "the focus row inside the window renders");
});

test("renderProgress: deeper nesting recurses to arbitrary depth", () => {
	const snap = [child("lvl1", "running", {
		children: [child("lvl2", "running", {
			children: [child("lvl3", "running", { children: [child("lvl4", "running")] })],
		})],
	})];
	const lines = renderProgress(mkState(snap), theme).split("\n");
	assert.ok(lines.some((l) => l.includes("lvl2")), "depth 2 renders");
	assert.ok(lines.some((l) => l.includes("lvl3")), "depth 3 renders");
	assert.ok(lines.some((l) => l.includes("lvl4")), "depth 4 renders");
	const indents = ["lvl1", "lvl2", "lvl3", "lvl4"].map((id) => {
		const line = lines.find((l) => l.includes(id))!;
		return (line.match(/^ +/) ?? [""])[0].length;
	});
	assert.ok(indents[0] < indents[1] && indents[1] < indents[2] && indents[2] < indents[3],
		`indent grows per level: ${indents.join(", ")}`);
});
