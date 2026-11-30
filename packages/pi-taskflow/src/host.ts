import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { RunState } from "taskflow-core";
import { loadRun, listRuns, requestDetachedCancel } from "taskflow-core";
import { createDetachedRunView } from "./detached-view.ts";

export interface TaskflowHostOptions {
	cwd?: string;
	ownership?: "session" | "detached";
}

/** Host-side access to detached taskflow runs. */
export function createTaskflowHost(pi: ExtensionAPI, opts: TaskflowHostOptions = {}) {
	const listeners = new Map<string, Set<(state: RunState | undefined) => void>>();
	const attachedRuns = new Set<string>();
	const cwd = opts.cwd ?? process.cwd();
	const ownership = opts.ownership ?? "session";
	const ownedChildren = new Set<ChildProcess>();
	let shutdownRegistered = false;
	let shutdownPromise: Promise<void> | undefined;
	const stopOwnedChildren = () => {
		if (shutdownPromise) return shutdownPromise;
		shutdownPromise = (async () => {
			for (const child of ownedChildren) {
				if (child.exitCode !== null || child.signalCode !== null) continue;
				if (child.pid && process.platform === "win32") {
					spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
				} else if (child.pid) {
					try { process.kill(-child.pid, "SIGTERM"); } catch {
					try { child.kill("SIGTERM"); } catch { /* already exited */ }
				}
				}
			}
		})();
		return shutdownPromise;
	};
	const publish = (runId: string) => {
		const state = loadRun(cwd, runId) ?? undefined;
		for (const listener of listeners.get(runId) ?? []) listener(state);
		return state;
	};
	return {
		start(runnerScript: string, contextFile: string, env: NodeJS.ProcessEnv): ChildProcess {
			const child = spawn(process.execPath, [runnerScript, contextFile], {
				detached: true, windowsHide: true, stdio: "ignore", env,
			});
			if (ownership === "detached") child.unref();
			else {
				ownedChildren.add(child);
				child.once("exit", () => ownedChildren.delete(child));
				if (!shutdownRegistered) {
					shutdownRegistered = true;
					pi.on("session_shutdown", stopOwnedChildren);
				}
			}
			return child;
		},
		attach(
			runId: string,
			ui: Parameters<typeof createDetachedRunView>[0]["ui"],
			options: { emitResult?: boolean } = {},
		) {
			const isFirstAttachment = !attachedRuns.has(runId);
			attachedRuns.add(runId);
			return createDetachedRunView({
				pi, ui, cwd, runId,
				emitResult: options.emitResult ?? isFirstAttachment,
			}).start();
		},
		status(runId: string) { return publish(runId); },
		stop(runId: string) {
			const state = publish(runId);
			if (state && state.status === "running" && state.detached) {
				requestDetachedCancel(cwd, runId, "Stopped by taskflow host");
			}
			return state;
		},
		wait(runId: string, intervalMs = 250): Promise<RunState | undefined> {
			return new Promise((resolve) => {
				const check = () => {
					const state = publish(runId);
					if (!state || state.status !== "running") resolve(state);
					else setTimeout(check, intervalMs);
				};
				check();
			});
		},
		subscribe(runId: string, listener: (state: RunState | undefined) => void) {
			const set = listeners.get(runId) ?? new Set();
			set.add(listener);
			listeners.set(runId, set);
			return () => { set.delete(listener); if (!set.size) listeners.delete(runId); };
		},
		list() { return listRuns(cwd); },
	};
}
