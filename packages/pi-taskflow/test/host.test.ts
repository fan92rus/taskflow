import { test } from "node:test";
import assert from "node:assert/strict";
import { createTaskflowHost } from "../src/host.ts";

test("host facade exposes detached run lifecycle methods", () => {
	const host = createTaskflowHost({} as never, { cwd: process.cwd() });
	for (const method of ["start", "attach", "status", "stop", "wait", "subscribe", "list"] as const) {
		assert.equal(typeof host[method], "function");
	}
	const unsubscribe = host.subscribe("missing", () => {});
	assert.equal(typeof unsubscribe, "function");
	unsubscribe();
});
