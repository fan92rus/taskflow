import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { RunState } from "taskflow-core";
import { loadRun, listRuns, requestDetachedCancel } from "taskflow-core";
import { createDetachedRunView } from "./detached-view.ts";
// pi-intercom is an optional peer: the type-only import is erased from the
// emitted JS, and the suppression lets minimal installs typecheck without it.
// @ts-ignore -- optional peer dependency may not be installed.
import type { IntercomExtensionEvent, IntercomExtensionRegistration } from "pi-intercom/extension-api";

/** Wire names come from pi-intercom/extension-api when it is installed; the
 *  literals are the same stable names for hosts without the optional peer. */
const INTERCOM_EXTENSION_API_SPECIFIER = "pi-intercom/extension-api";
interface IntercomExtensionApiConstants {
	INTERCOM_EXTENSION_REGISTER_EVENT?: unknown;
	INTERCOM_EXTENSION_REGISTRY_READY_EVENT?: unknown;
}
const extensionApiConstants: IntercomExtensionApiConstants = await import(INTERCOM_EXTENSION_API_SPECIFIER)
	.then((api) => api as IntercomExtensionApiConstants)
	.catch(() => ({}));

export const INTERCOM_REGISTER_EVENT = typeof extensionApiConstants.INTERCOM_EXTENSION_REGISTER_EVENT === "string"
	? extensionApiConstants.INTERCOM_EXTENSION_REGISTER_EVENT
	: "intercom:extension-register";
export const INTERCOM_REGISTRY_READY_EVENT = typeof extensionApiConstants.INTERCOM_EXTENSION_REGISTRY_READY_EVENT === "string"
	? extensionApiConstants.INTERCOM_EXTENSION_REGISTRY_READY_EVENT
	: "intercom:extension-registry-ready";
export const TASKFLOW_WAIT_NAMESPACE = "taskflow-wait";

export type TaskflowWaitEvent =
	| { type: "run_terminal"; runId: string; status: "completed" | "failed" | "aborted"; stopReason?: string; error?: string; diagnostics?: string[] }
	| { type: "intercom_ask"; askId: string; message: string; question?: string };

export interface TaskflowHostOptions {
	cwd?: string;
	ownership?: "session" | "detached";
}

interface IntercomEventBus {
	emit?: (name: string, payload: unknown) => void;
	on?: (name: string, listener: (payload: unknown) => void) => void;
}

/** Translate a real IntercomExtensionEvent into the generic host wait event. */
function toWaitEvent(raw: IntercomExtensionEvent): TaskflowWaitEvent | undefined {
	const message = raw as { type?: unknown; fromSessionId?: unknown; payload?: unknown };
	if (message.type !== "message" || typeof message.fromSessionId !== "string") return undefined;
	const payload = message.payload && typeof message.payload === "object" && !Array.isArray(message.payload)
		? message.payload as { askId?: unknown; message?: unknown; question?: unknown }
		: {};
	const question = typeof payload.question === "string" ? payload.question : undefined;
	const text = typeof payload.message === "string"
		? payload.message
		: typeof message.payload === "string" ? message.payload : question ?? "";
	return {
		type: "intercom_ask",
		askId: typeof payload.askId === "string" ? payload.askId : message.fromSessionId,
		message: text,
		question,
	};
}

/** Bind inbound pi-intercom extension messages to the host's wait broker. */
export function bindIntercomWaitEvents(pi: ExtensionAPI, emit: (event: TaskflowWaitEvent) => void): void {
	const bus = (pi as unknown as { events?: IntercomEventBus }).events;
	if (!bus?.emit) return;
	let registered = false;
	let channel: { unregister?: () => void } | undefined;
	const register = () => {
		// pi-intercom rejects a duplicate namespace, and it may emit
		// registry-ready after we have already registered eagerly.
		if (registered) return;
		registered = true;
		const registration: IntercomExtensionRegistration = {
			namespace: TASKFLOW_WAIT_NAMESPACE,
			ownerEligible: false,
			onReady: (readyChannel: { unregister?: () => void }) => { channel = readyChannel; },
			onEvent: (event: IntercomExtensionEvent) => {
				const waitEvent = toWaitEvent(event);
				if (waitEvent) emit(waitEvent);
			},
		};
		bus.emit?.(INTERCOM_REGISTER_EVENT, registration);
	};
	bus.on?.(INTERCOM_REGISTRY_READY_EVENT, register);
	register();
	if (typeof pi.on === "function") pi.on("session_shutdown", () => {
		try { channel?.unregister?.(); } catch { /* intercom session already ended */ }
	});
}

const waitBrokerByHost = new WeakMap<object, { listeners: Set<(event: TaskflowWaitEvent) => void>; pending: TaskflowWaitEvent[] }>();

export function createTaskflowHost(pi: ExtensionAPI, opts: TaskflowHostOptions = {}) {
	const listeners = new Map<string, Set<(state: RunState | undefined) => void>>();
	let waitBroker = waitBrokerByHost.get(pi as object);
	if (!waitBroker) {
		waitBroker = { listeners: new Set(), pending: [] };
		waitBrokerByHost.set(pi as object, waitBroker);
	}
	const waitListeners = waitBroker.listeners;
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
	const api = {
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
		emitWaitEvent(event: TaskflowWaitEvent) {
			if (waitListeners.size === 0) {
				waitBroker.pending.push(event);
				if (waitBroker.pending.length > 100) waitBroker.pending.shift();
				return;
			}
			for (const listener of waitListeners) listener(event);
		},
		registerWaitListener(listener: (event: TaskflowWaitEvent) => void) {
			waitListeners.add(listener);
			return () => waitListeners.delete(listener);
		},
		waitForEvent(timeoutMs?: number): Promise<TaskflowWaitEvent | undefined> {
			const queued = waitBroker.pending.shift();
			if (queued) return Promise.resolve(queued);
			return new Promise((resolve) => {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const dispose = api.registerWaitListener((event) => {
					if (timer) clearTimeout(timer);
					dispose();
					resolve(event);
				});
				if (timeoutMs !== undefined) timer = setTimeout(() => { dispose(); resolve(undefined); }, timeoutMs);
			});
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
				onTerminal: (event) => api.emitWaitEvent(event),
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
	return api;
}
