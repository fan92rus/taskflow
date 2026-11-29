#!/usr/bin/env node
/** Deterministic `pi --mode rpc` stand-in for the detached TUI harness tests. */
import { createInterface } from "node:readline";

const scenario = process.env.FAKE_DETACHED_RPC_SCENARIO ?? "success";
const out = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
	let request;
	try { request = JSON.parse(line); } catch { return; }
	if (request.type === "abort") { input.close(); process.exit(0); }
	if (request.type !== "prompt") return;

	out({ type: "agent_start" });
	out({ type: "tool_execution_start", toolCallId: "call-detach", toolName: "taskflow", args: {
		action: "run", name: "rpc-detach", detach: true, define: { name: "rpc-detach", phases: [] },
	} });
	if (scenario !== "missing-widget") {
		out({ type: "extension_ui_request", id: "widget-1", method: "setWidget",
			widgetKey: "taskflow:detached:rpc-detach-run-1",
			widgetLines: ["Taskflow rpc-detach running", "  ◐ work · 1/2 done"], placement: "aboveEditor" });
		out({ type: "extension_ui_request", id: "status-1", method: "setStatus",
			statusKey: "taskflow:detached:rpc-detach-run-1",
			statusText: "Taskflow rpc-detach running" });
	}
	if (scenario !== "missing-result") {
		out({ customType: "taskflow-run-result", details: {
			runId: "rpc-detach-run-1", finalOutput: "RPC_DETACH_OK",
			state: { status: "completed", phases: { work: { status: "done" } } },
		}, content: [{ type: "text", text: "Taskflow 'rpc-detach' completed. Run id: rpc-detach-run-1" }] });
	}
	out({ type: "agent_settled" });
	input.close();
});
