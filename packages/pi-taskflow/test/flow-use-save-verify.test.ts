/**
 * Incident 2026-12-10: action=save/verify promoted the advisory
 * "unresolved flow{use}" warning to a hard error even when the referenced
 * saved flow existed in the local flow store. These tests pin the tool path,
 * not just the core validator.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import registerTaskflow from "../src/index.ts";

function register(): ToolDefinition {
	let tool: ToolDefinition | undefined;
	registerTaskflow({
		on() {},
		registerCommand() {},
		registerTool(value: ToolDefinition) { if (value.name === "taskflow") tool = value; },
	} as unknown as ExtensionAPI);
	assert.ok(tool, "taskflow tool registered");
	return tool!;
}

function resultText(result: unknown): string {
	const value = result as { content?: Array<{ text?: unknown }>; details?: { message?: unknown } };
	const text = value.content?.map((item) => String(item.text ?? "")).join("\n") ?? "";
	return `${text}\n${String(value.details?.message ?? "")}`;
}

async function invoke(tool: ToolDefinition, action: "save" | "verify" | "compile" | "ir", define: unknown, cwd: string): Promise<unknown> {
	return tool.execute(`t2-${action}`, { action, define, scope: "project" }, undefined, undefined, {
		cwd, mode: "rpc", hasUI: false, ui: { notify() {} },
	} as unknown as ExtensionToolContext);
}

function parent(use: string, strict = true): unknown {
	return {
		name: "parent-fixture",
		strictInterpolation: strict,
		phases: [
			{ id: "child", type: "flow", use },
			{ id: "final", type: "script", run: "true", final: true, dependsOn: ["child"] },
		],
	};
}

const child = {
	name: "child-fixture",
	phases: [{ id: "work", type: "script", run: "true", final: true }],
};

test("action=save/verify accept a strict parent whose flow{use} child exists in the store", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "tf-t2-stored-child-"));
	try {
		const tool = register();
		const savedChild = await invoke(tool, "save", child, cwd);
		assert.ok(!(savedChild as { isError?: boolean }).isError, resultText(savedChild));

		const verified = await invoke(tool, "verify", parent(child.name), cwd);
		assert.ok(!(verified as { isError?: boolean }).isError, resultText(verified));
		assert.doesNotMatch(resultText(verified), /Strict interpolation|cannot be resolved statically/);

		const saved = await invoke(tool, "save", parent(child.name), cwd);
		assert.ok(!(saved as { isError?: boolean }).isError, resultText(saved));
		assert.equal(existsSync(join(cwd, ".pi", "taskflows", "parent-fixture.json")), true);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("action=compile/ir accept a strict parent whose flow{use} child exists in the store", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "tf-02j5-stored-child-"));
	try {
		const tool = register();
		const savedChild = await invoke(tool, "save", child, cwd);
		assert.ok(!(savedChild as { isError?: boolean }).isError, resultText(savedChild));

		for (const action of ["compile", "ir"] as const) {
			const result = await invoke(tool, action, parent(child.name), cwd);
			assert.ok(!(result as { isError?: boolean }).isError, `${action}: ${resultText(result)}`);
			assert.doesNotMatch(resultText(result), /Strict interpolation|cannot be resolved statically/);
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("action=compile/ir still block when the flow{use} child is absent from the store", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "tf-02j5-missing-child-"));
	try {
		const tool = register();
		for (const action of ["compile", "ir"] as const) {
			const result = await invoke(tool, action, parent("never-saved-child"), cwd);
			assert.equal((result as { isError?: boolean }).isError, true, `${action} must fail: ${resultText(result)}`);
			assert.match(resultText(result), /Strict interpolation|cannot be resolved statically/);
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("action=save/verify still block when the flow{use} child is absent from the store", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "tf-t2-missing-child-"));
	try {
		const tool = register();
		for (const action of ["verify", "save"] as const) {
			const result = await invoke(tool, action, parent("never-saved-child"), cwd);
			assert.equal((result as { isError?: boolean }).isError, true, `${action} must fail: ${resultText(result)}`);
			assert.match(resultText(result), /Strict interpolation/);
			assert.match(resultText(result), /cannot be resolved statically/);
		}
		assert.equal(existsSync(join(cwd, ".pi", "taskflows", "parent-fixture.json")), false);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("resolving a stored child still hard-fails a real confidentiality violation", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "tf-t2-real-violation-"));
	try {
		const tool = register();
		const publicChild = {
			name: "public-child",
			phases: [{
				id: "publish", type: "agent", agent: "executor", task: "publish", final: true,
				effects: [{
					id: "report", kind: "fs.write",
					target: { kind: "path", path: { workspace: "project", subpath: { literalPath: "leak.txt" }, intent: "create-file" } },
					confidentiality: "public", integrity: "project",
				}],
			}],
		};
		const savedChild = await invoke(tool, "save", publicChild, cwd);
		assert.ok(!(savedChild as { isError?: boolean }).isError, resultText(savedChild));

		const violatingParent = {
			name: "label-parent",
			strictInterpolation: true,
			phases: [
				{
					id: "read-secret", type: "agent", agent: "executor", task: "read",
					effects: [{ id: "secret-input", kind: "secret.read", target: { kind: "secret", secret: { secretId: "api-key" } } }],
				},
				{ id: "child", type: "flow", use: publicChild.name, dependsOn: ["read-secret"], final: true },
			],
		};
		for (const action of ["verify", "save", "compile", "ir"] as const) {
			const result = await invoke(tool, action, violatingParent, cwd);
			assert.equal((result as { isError?: boolean }).isError, true, `${action} must fail: ${resultText(result)}`);
			assert.match(resultText(result), /confidentiality-flow-violation|secret-input/);
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
