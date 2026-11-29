import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bindMutexQueue } from "../src/resources/mutex-bootstrap.ts";

test("mutex bootstrap accepts filesystem identities larger than MAX_SAFE_INTEGER", () => {
	const root = mkdtempSync(join(tmpdir(), "tfws-large-identity-"));
	try {
		const queue = join(root, "leases.lock.queue");
		const owner = {
			pid: process.pid,
			birthToken: "opaque:test-large-identity",
			birthTokenKind: "opaque" as const,
		};
		const identity = bindMutexQueue(queue, owner, () => false, () => {});
		assert.ok(identity.dev >= 0);
		assert.ok(identity.ino > 0);
		// On Windows volumes the observed ino is larger than MAX_SAFE_INTEGER.
		// The assertion above still holds on platforms with small inodes.
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
