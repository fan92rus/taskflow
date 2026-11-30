/**
 * fast-check property with an independent TUI oracle.
 *
 * The oracle does not call renderProgress or createDetachedRunView. It models
 * the observable contract only: repaint when user-visible state changes, stop
 * repainting after a terminal snapshot, mirror the first widget line into the
 * footer status, and post exactly one result message. Rendered lines are then
 * checked against a separate glyph contract (flow name, phase ids, counts).
 */
import assert from "node:assert/strict";
import fc from "fast-check";
import { test } from "node:test";
import { emptyUsage, type PhaseState, type RunState, type Taskflow } from "taskflow-core";
import { createDetachedRunView, DETACHED_RUN_RESULT_TYPE } from "../src/detached-view.ts";

const PHASE_IDS = ["prepare", "work", "report"] as const;
const def: Taskflow = {
	name: "oracle-detach",
	phases: PHASE_IDS.map((id, i) => ({ id, type: "script", run: `step-${i}`, final: i === PHASE_IDS.length - 1 })),
};

const phaseStatusArb = fc.constantFrom<PhaseState["status"]>("pending", "running", "done", "failed", "skipped");
const runStatusArb = fc.constantFrom<RunState["status"]>("running", "completed", "failed", "blocked", "paused");
const snapshotArb = fc.record({
	statuses: fc.array(phaseStatusArb, { minLength: PHASE_IDS.length, maxLength: PHASE_IDS.length }),
	status: runStatusArb,
	finalOutput: fc.stringMatching(/^[A-Z0-9_-]{0,12}$/),
	usageIn: fc.nat(50),
	usageOut: fc.nat(50),
}).map((raw) => makeState(raw.statuses, raw.status, raw.finalOutput, raw.usageIn, raw.usageOut));

const sequenceArb = fc.array(snapshotArb, { minLength: 1, maxLength: 6 }).chain((snapshots) => {
	const terminal = fc.constantFrom<RunState["status"]>("completed", "failed", "blocked", "paused");
	return terminal.map((status) => {
		const statuses = PHASE_IDS.map(() => status === "completed" ? "done" as const : "failed" as const);
		const last = makeState(statuses, status, `FINAL-${status}`, 7, 9);
		// Duplicates model repeated polling of the same on-disk snapshot.
		const withDuplicates = snapshots.flatMap((s, i) => i % 2 === 0 ? [s, s] : [s]);
		return [...withDuplicates, last, last];
	});
});

function makeState(
	statuses: PhaseState["status"][],
	status: RunState["status"],
	finalOutput: string,
	usageIn: number,
	usageOut: number,
): RunState {
	return {
		runId: "oracle-run",
		flowName: def.name,
		def,
		args: {},
		status,
		phases: Object.fromEntries(statuses.map((st, i) => [PHASE_IDS[i], {
			id: PHASE_IDS[i], status: st, error: st === "failed" ? `ERROR-${PHASE_IDS[i]}` : undefined,
			output: st === "failed" ? `DIAGNOSTIC-${PHASE_IDS[i]}\nline2` : undefined,
			usage: { ...emptyUsage(), input: usageIn, output: usageOut }, startedAt: 1,
		}])),
		createdAt: 1,
		updatedAt: 1,
		cwd: "/tmp",
		finalOutput,
	} as RunState;
}

/** Independent semantic identity: what an observer can distinguish. */
function signature(state: RunState): string {
	return [
		state.status,
		Object.values(state.phases).map((p) => `${p.id}:${p.status}:${p.usage?.input ?? 0}:${p.usage?.output ?? 0}`).join(","),
		state.finalOutput ?? "",
	].join("|");
}

interface OraclePaint { state: RunState }
interface OracleResult { state: RunState }

/** Predicts only event shape/count, never the rendered text. */
function oracle(sequence: RunState[]): { paints: OraclePaint[]; result: OracleResult | null } {
	const paints: OraclePaint[] = [];
	let result: OracleResult | null = null;
	let last = "";
	for (const state of sequence) {
		if (result) break; // terminal state stops the view
		const key = signature(state);
		if (key !== last) {
			last = key;
			paints.push({ state });
		}
		if (state.status !== "running") result = { state };
	}
	return { paints, result };
}

const NON_RUNNING_GLYPH: Record<string, string> = {
	done: "✓", failed: "✗", skipped: "⊘", pending: "○",
};
const SPINNER_GLYPHS = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function assertOracleLines(paint: OraclePaint, lines: string[]): void {
	const state = paint.state;
	assert.equal(lines.length, PHASE_IDS.length + 1 + (state.status === "running" ? 2 : 0), "header, phase rows, and running details");
	const header = lines[0]!;
	const phases = Object.values(state.phases);
	const done = phases.filter((p) => p.status === "done").length;
	assert.match(header, /taskflow/);
	assert.ok(header.includes(def.name), "header names the flow");
	assert.ok(header.includes(`${done}/${PHASE_IDS.length}`), "header reports done/total");
	if (state.status !== "running") {
		const glyph = state.status === "completed" ? "✓" : state.status === "failed" ? "✗" : state.status === "blocked" ? "⊗" : "‖";
		assert.ok(header.startsWith(glyph), `terminal header glyph ${glyph}`);
	}
	if (state.status === "running") {
		assert.match(lines.at(-2)!, /^phase: oracle-detach -> .+/);
		assert.match(lines.at(-1)!, /^params: agent=.+ model=.+ tools=.+ timeout=.+$/);
	}
	PHASE_IDS.forEach((id, i) => {
		const row = lines[i + 1]!;
		const st = state.phases[id]!.status;
		assert.ok(row.includes(id), `row ${i} names its phase`);
		if (st === "running") assert.ok(SPINNER_GLYPHS.some((g) => row.includes(g)), "running row has a spinner glyph");
		else assert.ok(row.includes(NON_RUNNING_GLYPH[st]!), `row ${i} has glyph for ${st}`);
	});
}

test("failed terminal diagnostics include error-only and output-only fallbacks", () => {
	for (const phase of [
		{ id: "work", status: "failed" as const, error: "boom", output: undefined },
		{ id: "work", status: "failed" as const, error: undefined, output: "first\nsecond\nthird\nfourth" },
	]) {
		const state = makeState(PHASE_IDS.map((id) => id === "work" ? "failed" : "done"), "failed", "", 0, 0);
		state.phases.work = { ...state.phases.work!, ...phase };
		let message: any;
		let widgetClearedAfterMessage = false;
		const view = createDetachedRunView({
			pi: { sendMessage: (value: unknown) => { message = value; } },
			ui: { setWidget: (_key, content) => { if (content === undefined) widgetClearedAfterMessage = message !== undefined; } },
			cwd: "/tmp", runId: "oracle-run", load: () => state,
		});
		view.poll();
		const text = message.content[0].text as string;
		assert.ok(text.includes("Phase: work"));
		if (phase.error) assert.ok(text.includes("Error: boom"));
		else {
			assert.ok(text.includes("Error: phase failed"));
			assert.ok(text.includes("Output:\nfirst\nsecond\nthird"));
			assert.ok(!text.includes("fourth"));
		}
		assert.equal(widgetClearedAfterMessage, true, "widget cleanup follows sendMessage");
	}
});

test("secondary attached watcher clears its view without emitting an owner result", () => {
	const state = makeState(PHASE_IDS.map(() => "done"), "completed", "FINAL", 0, 0);
	let messages = 0;
	const view = createDetachedRunView({
		pi: { sendMessage: () => { messages += 1; } },
		ui: { setWidget: () => {}, setStatus: () => {} },
		cwd: "/tmp", runId: "oracle-run", load: () => state, emitResult: false,
	});
	view.poll();
	view.poll();
	assert.equal(messages, 0);
	assert.equal(view.finished, true);
});

test("fast-check oracle: detached TUI surfaces match the state-sequence contract (seed=20261129)", () => {
	fc.assert(fc.property(sequenceArb, (sequence) => {
		const widgets: Array<string[] | undefined> = [];
		const statuses: Array<string | undefined> = [];
		const messages: any[] = [];
		const queue = [...sequence];
		const view = createDetachedRunView({
			pi: { sendMessage: (message: unknown, options?: unknown) => messages.push({ message, options }) },
			ui: {
				setWidget: (_key: string, content: unknown) => widgets.push(content as string[] | undefined),
				setStatus: (_key: string, text: string | undefined) => statuses.push(text),
			},
			cwd: "/tmp",
			runId: "oracle-run",
			load: () => queue.shift() ?? sequence.at(-1)!,
		});

		for (let i = 0; i < sequence.length; i += 1) view.poll();

		const expected = oracle(sequence);
		const paints = widgets.filter((w): w is string[] => w !== undefined);
		assert.equal(paints.length, expected.paints.length, "one widget repaint per visible state change");
		assert.equal(statuses.filter((s) => s !== undefined).length, expected.paints.length, "status mirrors each paint");
		assert.equal(widgets.at(-1), undefined, "terminal repaint clears the widget");
		assert.equal(statuses.at(-1), undefined, "terminal repaint clears the status");
		assert.equal(messages.length, expected.result ? 1 : 0, "exactly one terminal message");
		expected.paints.forEach((paint, i) => {
			assertOracleLines(paint, paints[i]!);
			assert.equal(statuses[i], paints[i]![0], "footer status is the first widget line");
		});
		if (expected.result) {
			assert.equal((messages[0]!.message as any).customType, DETACHED_RUN_RESULT_TYPE);
			assert.equal((messages[0]!.message as any).details.state.status, expected.result.state.status);
			assert.equal((messages[0]!.message as any).details.finalOutput, expected.result.state.finalOutput);
			const terminalText = (messages[0]!.message as any).content[0].text as string;
			const failed = Object.values(expected.result.state.phases).find((phase) => phase.status === "failed");
			if (expected.result.state.status === "failed" && failed?.error) {
				assert.ok(terminalText.includes(`Phase: ${failed.id}`));
				assert.equal(terminalText.split(failed.error).length - 1, 1, "failure error appears exactly once in terminal text");
				assert.ok(terminalText.includes(failed.output!.split("\n")[0]!));
			} else {
				assert.doesNotMatch(terminalText, /ERROR-/);
			}
			assert.deepEqual(messages[0]!.options, { triggerTurn: false });
		}
		assert.equal(view.finished, true, "terminal snapshot stops polling");
	}), { numRuns: 100, seed: 20261129 });
});
