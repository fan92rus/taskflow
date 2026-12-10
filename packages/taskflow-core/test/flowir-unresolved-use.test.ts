/** taskflow-02j.10: the compile-time admission policy for unresolved saved
 *  `flow{use}` children is a named core policy (default advisory, opt-in
 *  fail-closed "error"), owned by taskflow-core instead of the host adapter. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { compileTaskflowToIR } from "../src/flowir/index.ts";
import type { Phase, Taskflow } from "../src/schema.ts";

function flow(phases: Phase[], name = "policy-test"): Taskflow {
	return { name, phases } as Taskflow;
}

test("FlowIR unresolved-use policy: default stays advisory for an unresolved child", async () => {
	const f = flow([
		{ id: "nested", type: "flow", use: "missing-child", final: true } as Phase,
	]);
	const ir = await compileTaskflowToIR(f);
	assert.equal(ir.errors.length, 0, "advisory default emits no errors");
	assert.ok(
		ir.warnings.some((w) => w.message.includes("unresolved") || w.message.includes("cannot be resolved")),
		`advisory warning present: ${JSON.stringify(ir.warnings.map((w) => w.message))}`,
	);
	assert.ok(ir.hash !== undefined, "IR is content-addressed");
	assert.equal(ir.usedFallbackHash, false);
});

test("FlowIR unresolved-use policy: error fails closed when the child is unresolved", async () => {
	const f = flow([
		{ id: "nested", type: "flow", use: "missing-child" } as Phase,
		{
			id: "consumer",
			type: "agent",
			task: "consume",
			dependsOn: ["nested"],
			final: true,
			effects: [
				{ id: "pub", kind: "service.call", target: { kind: "service", service: { serviceId: "s" } } },
			],
		} as Phase,
	]);
	// Advisory default: the unknown-boundary taint stays a warning.
	const advisory = await compileTaskflowToIR(f, { resolveFlow: () => undefined });
	assert.equal(advisory.errors.length, 0, "advisory default: no hard errors");
	// Opt-in fail-closed policy: the same graph hard-fails in core.
	const strict = await compileTaskflowToIR(f, { resolveFlow: () => undefined, unresolvedUse: "error" });
	assert.ok(strict.errors.length > 0, `error policy fails closed: ${JSON.stringify(strict.errors)}`);
	assert.equal(strict.hash, undefined, "no content-addressed hash when errors exist");
});

test("FlowIR unresolved-use policy: a resolver that resolves the child stays clean under both policies", async () => {
	const f = flow([
		{ id: "nested", type: "flow", use: "stored-child", final: true } as Phase,
	]);
	const child: Taskflow = {
		name: "stored-child",
		phases: [{ id: "c1", type: "agent", task: "work" } as Phase],
	} as Taskflow;
	for (const unresolvedUse of [undefined, "error" as const]) {
		const ir = await compileTaskflowToIR(f, { resolveFlow: (name) => (name === "stored-child" ? child : undefined), unresolvedUse });
		assert.equal(ir.errors.length, 0, `policy ${unresolvedUse ?? "advisory"}: resolved child emits no errors`);
		assert.equal(ir.warnings.length, 0, `policy ${unresolvedUse ?? "advisory"}: resolved child emits no warnings`);
		assert.ok(ir.hash !== undefined, `policy ${unresolvedUse ?? "advisory"}: IR is content-addressed`);
	}
});