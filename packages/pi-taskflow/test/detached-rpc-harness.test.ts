/** PI-RPC harness contract tests, using the fake RPC child from pi-autoresearch's pattern. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const harness = fileURLToPath(new URL("../scripts/detached-rpc-harness.mjs", import.meta.url));
const fakePi = fileURLToPath(new URL("./fake-detached-rpc-pi.mjs", import.meta.url));

function run(scenario: string) {
	const dir = mkdtempSync(join(tmpdir(), "taskflow-rpc-harness-"));
	const log = join(dir, "session.jsonl");
	try {
		const result = spawnSync(process.execPath, [harness, "--cwd", dir, "--pi", fakePi, "--log", log, "--timeout-sec", "10"], {
			encoding: "utf8",
			env: { ...process.env, FAKE_DETACHED_RPC_SCENARIO: scenario },
			timeout: 15_000,
		});
		const frames = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
		return { result, frames };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("PI-RPC harness: accepts a detached run with live widget and terminal result", () => {
	const { result, frames } = run("success");
	assert.equal(result.status, 0, result.stderr);
	const summary = JSON.parse(result.stdout.trim());
	assert.equal(summary.code, 0);
	assert.deepEqual(summary.missing, []);
	assert.ok(frames.some((f) => f.direction === "to_pi" && f.record.type === "prompt"));
	assert.ok(frames.some((f) => f.record.method === "setWidget" && String(f.record.widgetKey).startsWith("taskflow:detached:")));
	assert.ok(frames.some((f) => f.record.method === "setStatus" && String(f.record.statusKey).startsWith("taskflow:detached:")));
	assert.ok(frames.some((f) => f.record.customType === "taskflow-run-result" && f.record.details.finalOutput === "RPC_DETACH_OK"));
	assert.ok(frames.some((f) => f.record.type === "agent_settled"));
});

test("PI-RPC harness: fails closed when the live widget is missing", () => {
	const { result } = run("missing-widget");
	assert.equal(result.status, 1, result.stderr);
	const summary = JSON.parse(result.stdout.trim());
	assert.equal(summary.code, 1);
	assert.ok(summary.missing.some((m: string) => m.includes("widget")));
});

test("PI-RPC harness: fails closed when the terminal result is missing", () => {
	const { result } = run("missing-result");
	assert.equal(result.status, 1, result.stderr);
	assert.ok(JSON.parse(result.stdout.trim()).missing.some((m: string) => m.includes("result")));
});
