import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	clearDetachedProcessRegistry, desugar, describeLoadFailure, DETACHED_CONTROL_VERSION,
	directoryIdentity, discoverAgents, getBuildInfo, getFlow, getFlowDiagnosed, isShorthand,
	killProcessTree, listFlows, listRuns, loadRun, MAX_DYNAMIC_NESTING, newRunId, readDefineFileWithSource,
	readSubagentSettings, requestDetachedCancel, resolveArgs, safeParse, saveRun,
	terminateDetachedProcessTrees, validateTaskflow, type DirectoryIdentity, type RunState, type Taskflow,
} from "taskflow-core";
import { createDetachedRunView } from "./detached-view.ts";
import { PI_TASKFLOW_PI_ENTRY_ENV, resolveParentPiCliEntry, runnerModulePath } from "./runner.ts";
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
	isIdle?: () => boolean;
	sessionManager?: { getSessionId(): string };
}

interface TaskflowDefinitionSource {
	flow?: string;
	define?: unknown;
	defineFile?: string;
	shorthand?: unknown;
}

export interface TaskflowLaunchRequest extends TaskflowDefinitionSource {
	args?: Record<string, unknown> | string;
	ownership?: TaskflowHostOptions["ownership"];
	attachUi?: Parameters<typeof createDetachedRunView>[0]["ui"];
	incremental?: boolean;
	reusedFromSearch?: boolean;
}

type ValidationOptions = NonNullable<Parameters<typeof validateTaskflow>[1]>;

export function resolveTaskflowDefinition(
	cwd: string,
	source: TaskflowDefinitionSource,
	options: Pick<ValidationOptions, "resolveFlow"> = {},
): {
	def: Taskflow;
	filePath?: string;
	sourceDirIdentity?: DirectoryIdentity;
} {
	let { define } = source;
	let filePath: string | undefined;
	let sourceDirIdentity: DirectoryIdentity | undefined;
	if (define === undefined && source.defineFile?.trim()) {
		const result = readDefineFileWithSource(resolve(cwd, source.defineFile));
		if (!result.ok) throw new Error(describeLoadFailure(result, "defineFile"));
		({ value: define, filePath, sourceDirIdentity } = result.value);
	}
	if (typeof define === "string") {
		const parsed = safeParse(define);
		if (!parsed || typeof parsed !== "object") {
			throw new Error(`'define' was passed as a string, not a JSON object. Pass it as a proper object, e.g.:\n` +
				`define: {"name":"my-flow","phases":[{"id":"step1","task":"do something"}]}`);
		}
		define = parsed;
	}
	let candidate = define ?? source.shorthand;
	if (candidate !== undefined) {
		if (isShorthand(candidate)) {
			try { candidate = desugar(candidate); } catch (e) {
				throw new Error(`Invalid shorthand: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		const validation = validateTaskflow(candidate, { cwd, resolveFlow: options.resolveFlow });
		if (!validation.ok) throw new Error(`Invalid taskflow:\n- ${validation.errors.join("\n- ")}`);
		return { def: candidate as Taskflow, filePath, sourceDirIdentity };
	}
	if (source.flow) {
		const saved = getFlowDiagnosed(cwd, source.flow);
		if (saved.ok) return saved.value;
		let hint = "";
		if (saved.reason === "missing") {
			const available = listFlows(cwd);
			hint = available.length
				? ` Available flows: ${available.map((f) => f.name).join(", ")}.`
				: " No saved flows found. Use action=save to create one, or pass 'define' for an inline flow.";
		}
		throw new Error(`${describeLoadFailure(saved, `Saved flow '${source.flow}'`)}.${hint}`);
	}
	throw new Error(`No taskflow definition provided. Use one of:\n` +
		`- define: {"name":"...","phases":[...]} (inline DSL object)\n` +
		`- task: "..." (shorthand single agent)\n` +
		`- tasks: [{"task":"..."},...] (shorthand parallel)\n` +
		`- chain: [{"task":"..."},...] (shorthand sequential)\n` +
		`- name: "saved-flow-name" (run a previously saved flow)`);
}

/** Check static inline sub-flows before handing the run to detached execution.
 * Interpolated string defs still resolve and validate in the runtime.
 * resolveFlow/cwd mirror the top-level stored-child policy (02j.6): a present
 * flow{use} child inside an inline sub-flow must resolve from the store; absent
 * children still fail closed. Both parameters are REQUIRED (taskflow-02j.15):
 * a future caller cannot forget forwarding them — the compiler enforces it. */
function validateInlineSubflows(
	def: Taskflow,
	parents: string[],
	resolveFlow: (name: string) => Taskflow | undefined,
	cwd: string,
): void {
	if (parents.length >= MAX_DYNAMIC_NESTING) return; // Runtime does not execute deeper inline defs.
	for (const phase of def.phases) {
		const raw = phase.def;
		if (phase.type !== "flow" || raw === undefined || typeof raw === "string") continue;
		const path = [...parents, phase.id];
		const label = `Inline sub-flow '${path.join(" / ")}'`;
		const child: Partial<Taskflow> | null = Array.isArray(raw) ? { phases: raw } : raw as Partial<Taskflow> | null;
		if (!child || typeof child !== "object" || !Array.isArray(child.phases)) {
			throw new Error(`Invalid taskflow:\n- ${label}: expected a Taskflow or phases array`);
		}
		if (!child.phases.length) continue; // An empty inline plan is a valid no-op.
		const wrapped: Taskflow = {
			...child,
			name: typeof child.name === "string" && child.name ? child.name : `${phase.id}-inline`,
			phases: child.phases,
		};
		const validation = validateTaskflow(wrapped, { dynamic: true, trustedDynamic: phase.defTrusted === true, resolveFlow, cwd });
		if (!validation.ok) {
			throw new Error(`Invalid taskflow:\n- ${label}: ${validation.errors.join("; ")}`);
		}
		validateInlineSubflows(wrapped, path, resolveFlow, cwd);
	}
}

export function makeRunState(
	def: Taskflow,
	args: Record<string, unknown>,
	cwd: string,
	flowSourceFile?: string,
	flowSourceDirIdentity?: DirectoryIdentity,
): RunState {
	const { packageVersion, gitCommit, schemaVersion } = getBuildInfo();
	return {
		runId: newRunId(def.name), flowName: def.name, def, args,
		status: "running", phases: {}, createdAt: Date.now(), updatedAt: Date.now(), cwd,
		flowSourceFile, flowSourceDirIdentity, invocationRootSnapshot: directoryIdentity(cwd),
		host: "pi", packageVersion, gitCommit, schemaVersion,
	};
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
		start(runnerScript: string, contextFile: string, env: NodeJS.ProcessEnv, owner = ownership): ChildProcess {
			if (owner === "session" && !shutdownRegistered) {
				pi.on("session_shutdown", stopOwnedChildren);
				shutdownRegistered = true;
			}
			const child = spawn(process.execPath, [runnerScript, contextFile], {
				detached: true, windowsHide: true, stdio: "ignore", env,
			});
			if (owner === "detached") child.unref();
			else {
				ownedChildren.add(child);
				child.once("close", () => ownedChildren.delete(child));
			}
			return child;
		},
		/** Return after spawn and run-state handoff, not after flow completion.
		 * Later runner crashes are exposed as a failed run with a __detach__ error. */
		async launch(request: TaskflowLaunchRequest): Promise<{ runId: string; state: RunState; child: ChildProcess }> {
			// Detached inline launches use the same stored-child policy as save/verify/compile:
			// the runtime loader is authoritative, so a present flow{use} child must resolve.
			// Missing children and real effect violations still fail closed below.
			const resolveFlow = (name: string) => getFlow(cwd, name)?.def;
			const { def, filePath, sourceDirIdentity } = resolveTaskflowDefinition(cwd, request, { resolveFlow });
			const provided = typeof request.args === "string" ? safeParse(request.args) : request.args;
			const args = resolveArgs(def, provided && typeof provided === "object" && !Array.isArray(provided)
				? provided as Record<string, unknown> : undefined);
			const validation = validateTaskflow(def, { args, cwd, resolveFlow });
			if (!validation.ok) throw new Error(`Invalid taskflow:\n- ${validation.errors.join("\n- ")}`);
			if (request.define != null) validateInlineSubflows(def, [], resolveFlow, cwd);
			for (const warning of validation.warnings) console.warn(`[taskflow:${def.name}] ${warning}`);

			const state = makeRunState(def, args, cwd, filePath, sourceDirIdentity);
			const detachedSettings = readSubagentSettings();
			const { piChild, maxKeptRuns, maxRunAgeDays } = detachedSettings.taskflow;
			const retention = { maxKeep: maxKeptRuns, maxAgeDays: maxRunAgeDays };
			state.detached = true;
			state.detachedStartedAt = Date.now();
			state.detachedControlVersion = DETACHED_CONTROL_VERSION;
			state.detachedInstanceId = randomUUID();
			state.detachedRetention = retention;
			const agentScope = def.agentScope ?? "user";
			const agents = discoverAgents(cwd, agentScope, detachedSettings.modelRoles, detachedSettings.taskflow).agents;
			let tempDir: string | undefined;
			let spawnedChild: ChildProcess | undefined;
			const cleanup = () => {
				if (tempDir) {
					try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* child may already have cleaned up */ }
				}
			};
			const fail = (current: RunState, message: string) => {
				current.status = "failed";
				current.phases["__detach__"] = { id: "__detach__", status: "failed", endedAt: Date.now(), error: message.slice(0, 2_000) };
				saveRun(current, retention);
			};
			try {
				tempDir = mkdtempSync(join(tmpdir(), "taskflow-detach-"));
				chmodSync(tempDir, 0o700);
				const contextFile = join(tempDir, "context.json");
				const startFile = join(tempDir, "start");
				// The runner self-reports its path: src/runner.ts in dev, dist/runner.js in a release.
				writeFileSync(contextFile, JSON.stringify({
					runId: state.runId, defName: def.name, args, cwd,
					runnerModule: runnerModulePath(), runnerFactoryExport: "createPiSubagentRunner",
					runnerConfig: piChild, waitForStart: true, incremental: request.incremental === true,
					reusedSavedName: request.reusedFromSearch === true ? request.flow?.trim() || undefined : undefined,
					agents, globalThinking: detachedSettings.globalThinking, agentScope,
					maxKeptRuns, maxRunAgeDays, detachedInstanceId: state.detachedInstanceId,
				}), { encoding: "utf-8", flag: "wx", mode: 0o600 });

				// No .js suffix: taskflow-core's wildcard export adds the correct extension.
				const runnerScript = fileURLToPath(import.meta.resolve("taskflow-core/detached-runner"));
				const env: NodeJS.ProcessEnv = { ...process.env, TASKFLOW_DETACHED_RUNNER: "1" };
				if (runnerScript.endsWith(".ts")) {
					env.NODE_OPTIONS = [env.NODE_OPTIONS, "--conditions=development"].filter(Boolean).join(" ");
				}
				const parentPiEntry = resolveParentPiCliEntry();
				if (parentPiEntry) env[PI_TASKFLOW_PI_ENTRY_ENV] = parentPiEntry;
				saveRun(state, retention);
				const child = api.start(runnerScript, contextFile, env, request.ownership);
				spawnedChild = child;
				const markEarlyExit = (message: string) => {
					cleanup();
					try {
						const current = loadRun(cwd, state.runId);
						if (current?.status !== "running" || current.pid !== child.pid) return;
						if (current.detachedInstanceId) {
							terminateDetachedProcessTrees(cwd, current.runId, current.detachedInstanceId);
							clearDetachedProcessRegistry(cwd, current.runId, current.detachedInstanceId);
						}
						fail(current, message);
					} catch { /* best-effort: an event handler must not throw */ }
				};
				child.once("exit", (code, signal) => markEarlyExit(`Detached runner exited with ${signal ? `signal ${signal}` : `code ${code}`} before completing.`));
				child.on("error", (err) => markEarlyExit(`Failed to spawn detached runner: ${err.message}`));
				await once(child, "spawn");
				state.pid = child.pid;
				saveRun(state, retention);
				writeFileSync(startFile, "start\n", { encoding: "utf-8", flag: "wx", mode: 0o600 });
				if (request.attachUi) api.attach(state.runId, request.attachUi);
				return { runId: state.runId, state, child };
			} catch (error) {
				if (spawnedChild?.pid) killProcessTree(spawnedChild.pid, "SIGKILL", spawnedChild);
				cleanup();
				const message = error instanceof Error ? error.message : String(error);
				try { fail(state, `Failed to launch detached runner: ${message}`); } catch { /* preserve launch cause */ }
				throw new Error(`Failed to start detached taskflow: ${message}`, { cause: error });
			}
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
				isIdle: opts.isIdle,
				sessionManager: opts.sessionManager,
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
