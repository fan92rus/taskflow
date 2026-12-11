/**
 * `path`-typed cwd arguments: an absolute, host-absolute directory selected at
 * launch time.
 *
 * The `relative-path` bridge keeps its portable, invocation-root-anchored
 * semantics byte-identical. `path` exists because a saved flow cannot express
 * an out-of-repo worktree (agile-focus-worktree incident): the value is an
 * absolute path supplied by the launcher, resolved at launch, and rejected
 * fail-closed when it is relative, UNC/device-qualified, dot-segment-bearing,
 * or does not name an existing directory.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { AgentConfig } from "../src/agents.ts";
import { normalizeAbsolutePath, resolveAbsoluteCwdArg } from "../src/cwd-bridge.ts";
import { compileTaskflowToFlowIR } from "../src/flowir/index.ts";
import type { RunResult } from "../src/host/runner-types.ts";
import { executeTaskflow, type RuntimeDeps } from "../src/runtime.ts";
import { validateTaskflow, type Taskflow } from "../src/schema.ts";
import type { RunState } from "../src/store.ts";
import { emptyUsage } from "../src/usage.ts";

const AGENTS: AgentConfig[] = [
	{ name: "a", description: "test", systemPrompt: "", source: "user", filePath: "" },
];

function tmpDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function success(agent: string, task: string, output = "ok"): RunResult {
	return { agent, task, exitCode: 0, output, stderr: "", usage: emptyUsage(), stopReason: "end" };
}

function state(def: Taskflow, root: string, args: Record<string, unknown>): RunState {
	return {
		runId: "cwd-path-run",
		flowName: def.name,
		def,
		args,
		status: "running",
		phases: {},
		createdAt: Date.now(),
		updatedAt: Date.now(),
		cwd: root,
	};
}

function pathDef(cwd = "{args.wt}"): Taskflow {
	return {
		name: "cwd-path",
		args: { wt: { type: "path", required: true } },
		phases: [{ id: "work", type: "agent", agent: "a", task: "review", cwd, final: true }],
	};
}

test("absolute path grammar accepts host-absolute directories and rejects ambiguous forms", () => {
	const good = process.platform === "win32" ? "C:\\work\\wt\\pkg" : "/srv/work/wt/pkg";
	const accepted = normalizeAbsolutePath(good);
	assert.equal(accepted.ok, true, accepted.ok ? "" : accepted.message);

	for (const bad of [
		"",
		".",
		"..",
		"repo",
		"a/../b",
		"/a/../b",
		"\\\\server\\share",
		"//server/share",
		"\\\\?\\C:\\device",
		"\\\\.\\device",
		"C:relative-drive",
		// A rooted-but-drive-less Windows path resolves against the *current*
		// drive, so it is not reproducible across launches.
		...(process.platform === "win32" ? ["/repo"] : []),
		`${process.platform === "win32" ? "C:\\work" : "/work"}\0tail`,
		`${process.platform === "win32" ? "C:\\work" : "/work"}\nlog`,
		42,
		null,
	]) {
		const result = normalizeAbsolutePath(bad);
		assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(bad)}`);
	}
});

test("absolute resolver accepts an existing directory outside the invocation root", () => {
	const root = tmpDir("taskflow-cwd-path-root-");
	const outside = tmpDir("taskflow-cwd-path-outside-");
	try {
		const resolved = resolveAbsoluteCwdArg("wt", outside);
		assert.equal(resolved.ok, true, resolved.ok ? "" : resolved.message);
		const normalized = normalizeAbsolutePath(outside);
		assert.equal(normalized.ok, true);
		if (resolved.ok && normalized.ok) {
			assert.equal(resolved.value.argName, "wt");
			assert.equal(resolved.value.absolutePath, fs.realpathSync(outside));
			assert.equal(resolved.value.logicalPath, normalized.value);
			assert.equal(path.isAbsolute(resolved.value.absolutePath), true);
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
});

test("absolute resolver fails closed for missing, relative, malformed, and non-directory values", () => {
	const base = tmpDir("taskflow-cwd-path-fail-");
	try {
		const file = path.join(base, "file.txt");
		fs.writeFileSync(file, "x");
		const cases: Array<[unknown, string]> = [
			[undefined, "TF_CWD_ARG_MISSING"],
			["repo", "TF_CWD_ARG_INVALID"],
			["../escape", "TF_CWD_ARG_INVALID"],
			["\\\\server\\share", "TF_CWD_ARG_INVALID"],
			[path.join(base, "missing"), "TF_CWD_TARGET_INVALID"],
			[file, "TF_CWD_TARGET_INVALID"],
		];
		for (const [value, code] of cases) {
			const result = resolveAbsoluteCwdArg("wt", value);
			assert.equal(result.ok, false, `expected failure for ${JSON.stringify(value)}`);
			if (!result.ok) assert.equal(result.code, code);
		}
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("validateTaskflow: path-typed cwd validates, other arg types stay rejected", () => {
	const accepted = validateTaskflow(pathDef());
	assert.equal(accepted.ok, true, accepted.errors.join("; "));

	const stringArg = validateTaskflow({
		name: "x",
		args: { wt: { type: "string" } },
		phases: [{ id: "p", type: "agent", task: "t", cwd: "{args.wt}" }],
	});
	assert.equal(stringArg.ok, false);
	assert.match(stringArg.errors.join("\n"), /cwd argument 'wt' must be declared with type 'relative-path' or 'path'/);

	const numberArg = validateTaskflow({
		name: "x",
		args: { wt: { type: "number" } },
		phases: [{ id: "p", type: "agent", task: "t", cwd: "{args.wt}" }],
	});
	assert.equal(numberArg.ok, false);

	const concatenated = validateTaskflow(pathDef("root/{args.wt}"));
	assert.equal(concatenated.ok, false);
	assert.match(concatenated.errors.join("\n"), /must be exactly one whole \{args\.X\} placeholder/);

	const undeclared = validateTaskflow({
		name: "x",
		phases: [{ id: "p", type: "agent", task: "t", cwd: "{args.wt}" }],
	});
	assert.equal(undeclared.ok, false);
	assert.match(undeclared.errors.join("\n"), /references undeclared argument 'wt'/);
});

test("validateTaskflow: retry is restricted only for relative-path cwd args", () => {
	const withPathRetry = validateTaskflow({
		...pathDef(),
		phases: [{ id: "work", type: "agent", agent: "a", task: "review", cwd: "{args.wt}", retry: { max: 3 }, onBlock: "retry" }],
	});
	assert.equal(withPathRetry.errors.some((error) => /retry\.max > 0/i.test(error)), false, withPathRetry.errors.join("; "));

	const withRelativePathRetry = validateTaskflow({
		name: "cwd-relative-path",
		args: { wt: { type: "relative-path", required: true } },
		phases: [{ id: "work", type: "agent", task: "review", cwd: "{args.wt}", retry: { max: 3 }, onBlock: "retry" }],
	});
	assert.equal(withRelativePathRetry.ok, false);
	assert.match(withRelativePathRetry.errors.join("\n"), /cannot use retry\.max > 0/i);

	const withCrossRun = validateTaskflow({
		...pathDef(),
		phases: [{ id: "work", type: "agent", agent: "a", task: "review", cwd: "{args.wt}", cache: { scope: "cross-run" } }],
	});
	assert.equal(withCrossRun.ok, false);
	assert.match(withCrossRun.errors.join("\n"), /cross-run/i);
});

test("validateTaskflow: a path default and invocation value must be absolute", () => {
	const relativeDefault = validateTaskflow({
		name: "x",
		args: { wt: { type: "path", default: "repo/wt" } },
		phases: [{ id: "p", type: "agent", task: "t" }],
	});
	assert.equal(relativeDefault.ok, false);
	assert.match(relativeDefault.errors.join("\n"), /Argument 'wt' default/);

	const absolute = process.platform === "win32" ? "C:\\work\\wt" : "/srv/work/wt";
	const absoluteDefault = validateTaskflow({
		name: "x",
		args: { wt: { type: "path", default: absolute } },
		phases: [{ id: "p", type: "agent", task: "t" }],
	});
	assert.equal(absoluteDefault.ok, true, absoluteDefault.errors.join("; "));

	const relativeInvocation = validateTaskflow(pathDef(), { args: { wt: "repo/wt" } });
	assert.equal(relativeInvocation.ok, false);
	assert.match(relativeInvocation.errors.join("\n"), /Argument 'wt' invocation/);

	const absoluteInvocation = validateTaskflow(pathDef(), { args: { wt: absolute } });
	assert.equal(absoluteInvocation.ok, true, absoluteInvocation.errors.join("; "));
});

test("path-typed cwd resolves an absolute directory outside the invocation root at launch", async () => {
	const root = tmpDir("taskflow-cwd-path-runtime-root-");
	const outside = tmpDir("taskflow-cwd-path-runtime-outside-");
	let observed = "";
	try {
		const result = await executeTaskflow(state(pathDef(), root, { wt: outside }), {
			cwd: root,
			agents: AGENTS,
			runTask: async (cwd, _agents, agent, task, opts) => {
				observed = opts?.cwd ?? cwd;
				return success(agent, task);
			},
		});
		assert.equal(result.ok, true, result.finalOutput);
		assert.equal(fs.realpathSync(observed), fs.realpathSync(outside));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
});

test("path-typed cwd fails closed without running the phase for bad values", async () => {
	const root = tmpDir("taskflow-cwd-path-runtime-bad-");
	let calls = 0;
	try {
		const sep = path.sep;
		const cases: Array<[string, RegExp]> = [
			["repo/wt", /must be an absolute path/i],
			["../escape", /must be an absolute path/i],
			[`${root}${sep}..${sep}escape`, /'\.\.' segments/i],
			[path.join(root, "missing"), /TF_CWD_TARGET_INVALID/],
		];
		for (const [value, expected] of cases) {
			calls = 0;
			const result = await executeTaskflow(state(pathDef(), root, { wt: value }), {
				cwd: root,
				agents: AGENTS,
				runTask: async (_cwd, _agents, agent, task) => {
					calls++;
					return success(agent, task);
				},
			});
			assert.equal(result.ok, false, `expected failure for ${value}`);
			const diagnostics = `${result.state.phases.work?.error ?? ""}\n${result.finalOutput}`;
			assert.match(diagnostics, expected);
			assert.equal(calls, 0);
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("path-typed cwd does not bind a resolve-only workspace capability", async () => {
	const root = tmpDir("taskflow-cwd-path-session-root-");
	const outside = tmpDir("taskflow-cwd-path-session-outside-");
	let binds = 0;
	try {
		const result = await executeTaskflow(state(pathDef(), root, { wt: outside }), {
			cwd: root,
			cwdBridgeMode: "resolve-only",
			agents: AGENTS,
			workspaceSession: {
				bindPhase: async () => {
					binds++;
					throw new Error("path-typed cwd must not consume an invocation-relative capability");
				},
			} as unknown as RuntimeDeps["workspaceSession"],
			runTask: async (_cwd, _agents, agent, task) => success(agent, task),
		});
		assert.equal(result.ok, true, result.finalOutput);
		assert.equal(binds, 0);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
});

test("string interpolation stays substring-capable: branch/merge-lock values need no new arg type", async () => {
	const root = tmpDir("taskflow-cwd-path-substr-root-");
	const worktree = tmpDir("taskflow-cwd-path-substr-wt-");
	try {
		const def: Taskflow = {
			name: "cwd-path-substring",
			args: { issue: { type: "string", required: true }, repoCwd: { type: "path", required: true } },
			phases: [{
				id: "echo",
				type: "script",
				run: [
					"node",
					"-e",
					"process.stdout.write([process.argv[1], process.argv[2]].join('|'))",
					"tf-focus/{args.issue}",
					"{args.repoCwd}/.git/agile-focus.lock",
				],
				final: true,
			}],
		};
		const result = await executeTaskflow(state(def, root, { issue: "42", repoCwd: worktree }), {
			cwd: root,
			agents: AGENTS,
			runTask: async (_cwd, _agents, agent, task) => success(agent, task),
		});
		assert.equal(result.ok, true, result.finalOutput);
		assert.equal(result.finalOutput, `tf-focus/42|${worktree}/.git/agile-focus.lock`);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(worktree, { recursive: true, force: true });
	}
});

test("FlowIR records path-typed cwd as host-absolute and keeps relative-path semantics", () => {
	const pathCompiled = compileTaskflowToFlowIR(pathDef());
	const pathPayload = pathCompiled.canonical.nodes[0]?.payload as Record<string, unknown>;
	assert.deepEqual(pathPayload.cwdUse, {
		kind: "host-absolute-arg",
		arg: "wt",
		access: "read-write",
		intent: "existing-directory",
	});
	assert.equal("cwd" in pathPayload, false);

	const relativeCompiled = compileTaskflowToFlowIR({
		name: "cwd-relpath-ir",
		args: { wt: { type: "relative-path", required: true } },
		phases: [{ id: "work", type: "agent", agent: "a", task: "t", cwd: "{args.wt}", final: true }],
	});
	const relativePayload = relativeCompiled.canonical.nodes[0]?.payload as Record<string, unknown>;
	assert.equal((relativePayload.cwdUse as { kind?: string }).kind, "invocation-relative-arg");
});

test("relative-path semantics are unchanged: absolute values stay rejected", async () => {
	const root = tmpDir("taskflow-cwd-relpath-root-");
	const outside = tmpDir("taskflow-cwd-relpath-outside-");
	let called = false;
	try {
		const def: Taskflow = {
			name: "cwd-relpath",
			args: { package: { type: "relative-path", required: true } },
			phases: [{ id: "work", type: "agent", agent: "a", task: "t", cwd: "{args.package}", final: true }],
		};
		// A host-absolute value spelled with portable separators must still fail the
		// relative-path grammar itself (not merely the backslash rule).
		const result = await executeTaskflow(state(def, root, { package: outside.replace(/\\/g, "/") }), {
			cwd: root,
			cwdBridgeMode: "resolve-only",
			agents: AGENTS,
			runTask: async (_cwd, _agents, agent, task) => {
				called = true;
				return success(agent, task);
			},
		});
		assert.equal(result.ok, false);
		const diagnostics = `${result.state.phases.work?.error ?? ""}\n${result.finalOutput}`;
		assert.match(diagnostics, /must be relative|TF_CWD_ARG_INVALID/);		assert.equal(called, false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
});
