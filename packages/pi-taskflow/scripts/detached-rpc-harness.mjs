#!/usr/bin/env node
/**
 * PI-RPC harness for the detached taskflow TUI.
 *
 * Mirrors the pi-autoresearch `scripts/research-rpc.mjs` pattern: spawn
 * `pi --mode rpc`, speak LF-delimited JSON, log both directions, and verify that
 * a detached run emitted a live widget plus a rendered terminal result. The
 * `--pi` option accepts a fake RPC child for deterministic tests.
 *
 * Exit codes: 0 evidence complete, 1 protocol/evidence failure, 2 bad args.
 */
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { delimiter, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const jsonLine = (value) => `${JSON.stringify(value)}\n`;
const usage = () => "Usage: node scripts/detached-rpc-harness.mjs --cwd <dir> [--pi <path>] [--prompt <text>] [--timeout-sec <n>] [--log <path>]";

function parseArgs(argv) {
	const args = {};
	for (let i = 0; i < argv.length; i += 1) {
		const key = argv[i];
		if (key === "--help") return { help: true };
		if (!key.startsWith("--")) throw new Error(`Unexpected argument: ${key}`);
		const value = argv[i + 1];
		if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${key}`);
		args[key.slice(2)] = value;
		i += 1;
	}
	if (!args.cwd) throw new Error("--cwd is required");
	return args;
}

function resolvePiExecutable(pi) {
	if (process.platform !== "win32" || extname(pi)) return pi;
	const extensions = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";");
	for (const directory of (process.env.PATH ?? "").split(delimiter)) {
		for (const extension of extensions) {
			const candidate = join(directory, `${pi}${extension.toLowerCase()}`);
			if (existsSync(candidate)) return candidate;
		}
	}
	return pi;
}

function piLaunch(pi) {
	pi = resolvePiExecutable(pi);
	if (/\.m?js$/i.test(pi)) return { command: process.execPath, args: [pi, "--mode", "rpc"] };
	if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(pi)) {
		return { command: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `""${pi}" --mode rpc"`], verbatim: true };
	}
	return { command: pi, args: ["--mode", "rpc"] };
}

export function collectEvidence(frames) {
	const detachStart = frames.find((f) =>
		f.type === "tool_execution_start" && f.toolName === "taskflow" && f.args?.detach === true);
	const widget = frames.find((f) =>
		f.type === "extension_ui_request" && f.method === "setWidget" &&
		String(f.widgetKey ?? "").startsWith("taskflow:detached:") &&
		Array.isArray(f.widgetLines));
	const status = frames.find((f) =>
		f.type === "extension_ui_request" && f.method === "setStatus" &&
		String(f.statusKey ?? "").startsWith("taskflow:detached:"));
	const isResult = (f) => f.customType === "taskflow-run-result" ||
		f.message?.customType === "taskflow-run-result" ||
		f.entry?.customType === "taskflow-run-result" ||
		(f.type === "tool_execution_end" && f.result?.details?.customType === "taskflow-run-result");
	const result = frames.find(isResult);
	const settled = frames.some((f) => f.type === "agent_settled");
	const missing = [];
	if (!detachStart) missing.push("detached taskflow tool start");
	if (!widget) missing.push("live detached widget lines");
	if (!status) missing.push("live detached footer status");
	if (!result) missing.push("taskflow-run-result message");
	if (!settled) missing.push("agent_settled");
	return { ok: missing.length === 0, missing, detachStart, widget, status, result, settled };
}

export async function runHarness(args) {
	const pi = args.pi ?? "pi";
	const cwd = resolve(args.cwd);
	const logPath = args.log ? resolve(args.log) : undefined;
	const timeoutMs = Math.max(1, Number(args["timeout-sec"] ?? 120)) * 1000;
	const prompt = args.prompt ?? "Run taskflow with action=run, detach=true and a tiny script flow, then report the result.";
	const frames = [];
	const log = (direction, record) => {
		frames.push({ direction, ...record });
		if (logPath) appendFileSync(logPath, jsonLine({ direction, record, ts: Date.now() }));
	};

	const launch = piLaunch(pi);
	const child = spawn(launch.command, launch.args, {
		cwd,
		windowsHide: true,
		stdio: ["pipe", "pipe", "pipe"],
		...(launch.verbatim ? { windowsVerbatimArguments: true } : {}),
	});
	let buffer = "";
	let stderr = "";
	let settled = false;
	let settledSeen = false;
	let resolveDone;
	const done = new Promise((r) => { resolveDone = r; });
	const timer = setTimeout(() => finish(1, `timeout after ${timeoutMs}ms`), timeoutMs);

	function finish(code, reason) {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		try { child.stdin.write(jsonLine({ type: "abort" })); } catch { /* best-effort */ }
		try { child.stdin.end(); } catch { /* already closed */ }
		if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
		resolveDone({ code, reason, evidence: collectEvidence(frames), stderr });
	}

	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		let newline;
		while ((newline = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (!line) continue;
			let record;
			try { record = JSON.parse(line); }
			catch { log("wrapper", { event: "invalid_jsonl", line }); continue; }
			log("from_pi", record);
			if (record.type === "agent_settled") settledSeen = true;
			// The detached run can finish AFTER the prompting turn settles, so keep
			// the RPC session alive until the widget + result frames actually arrive.
			if (settledSeen) {
				const evidence = collectEvidence(frames);
				if (evidence.ok) finish(0, "evidence complete");
			}
		}
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
	child.once("error", (error) => finish(1, `spawn failed: ${error.message}`));
	child.once("close", (code) => {
		if (!settled) {
			const evidence = collectEvidence(frames);
			finish(evidence.ok && code === 0 ? 0 : 1, evidence.ok ? `child exit ${code}` : `child exit ${code}; missing: ${evidence.missing.join(", ")}`);
		}
	});

	child.stdin.write(jsonLine({ type: "prompt", id: "detached-rpc-1", message: prompt }));
	log("to_pi", { type: "prompt", id: "detached-rpc-1", message: prompt });
	return done;
}

async function main() {
	let args;
	try { args = parseArgs(process.argv.slice(2)); }
	catch (error) { console.error(`${error.message}\n${usage()}`); return 2; }
	if (args.help) { console.log(usage()); return 0; }
	const result = await runHarness(args);
	if (args.log) writeFileSync(args.log, "", { flag: "a" });
	console.log(JSON.stringify({ code: result.code, reason: result.reason, missing: result.evidence.missing }));
	return result.code;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
	process.exitCode = await main();
}
