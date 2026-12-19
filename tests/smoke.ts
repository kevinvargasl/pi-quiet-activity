import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mock } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	AssistantMessageComponent,
	initTheme,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { toolActivityLabel } from "../activity/labels.ts";
import { formatElapsedTime } from "../activity/timer.ts";
import quietActivity from "../index.ts";

type EventHandler = (event: unknown, ctx: TestContext) => unknown;

interface TestContext {
	mode: "tui" | "rpc" | "json" | "print";
	ui: {
		theme: { fg(name: string, text: string): string };
		setWorkingMessage(message?: string): void;
		setWorkingVisible(): void;
		setStatus(): never;
		notify(message: string): void;
	};
	isIdle(): boolean;
}

interface Harness {
	ctx: TestContext;
	events: Map<string, EventHandler>;
	state: { notification?: string; workingMessage?: string };
	toggle: (ctx: TestContext) => void;
	command: (args: string, ctx: TestContext) => Promise<void>;
}

interface RenderFixture {
	final: AssistantMessageComponent;
	finalMessage: AssistantMessage;
	process: AssistantMessageComponent;
	tool: ToolExecutionComponent;
}

function createHarness(): Harness {
	const events = new Map<string, EventHandler>();
	const state: Harness["state"] = {};
	let shortcutKey: string | undefined;
	let toggle: Harness["toggle"] | undefined;
	let command: Harness["command"] | undefined;
	const fakePi = {
		getPendingNamespaces: () => [{ namespace: { name: "mcp__docs" } }],
		registerShortcut(key: string, options: { handler: Harness["toggle"] }) {
			shortcutKey = key;
			toggle = options.handler;
		},
		registerCommand(_name: string, options: { handler: Harness["command"] }) {
			command = options.handler;
		},
		on(name: string, handler: EventHandler) {
			events.set(name, handler);
		},
	} as unknown as ExtensionAPI;
	const ctx: TestContext = {
		mode: "tui",
		ui: {
			theme: { fg: (_name, text) => text },
			setWorkingMessage: (message) => {
				state.workingMessage = message;
			},
			setWorkingVisible() {},
			setStatus(): never {
				throw new Error("quiet activity must not use the footer");
			},
			notify: (message) => {
				state.notification = message;
			},
		},
		isIdle: () => true,
	};

	quietActivity(fakePi);
	assert.equal(shortcutKey, "f9");
	assert(toggle);
	assert(command);
	return { ctx, events, state, toggle, command };
}

function emit(harness: Harness, name: string, event: unknown = {}): unknown {
	return harness.events.get(name)?.(event, harness.ctx);
}

function assertSafeActivityLabels(): void {
	const label = toolActivityLabel("bash", {
		command: "API_KEY=supersecret curl https://example.test?token=abc\u001b[2J",
	});
	assert.doesNotMatch(label, /supersecret|abc|\u001b/);
	assert.match(label, /\[redacted\]/);

	assert.equal(
		toolActivityLabel("mcp", { server: "context7" }),
		"Using MCP context7",
	);
	assert.equal(
		toolActivityLabel("mcp", {
			server: "context7",
			tool: "resolve-library-id",
		}),
		"Calling MCP context7/resolve-library-id",
	);
	assert.equal(
		toolActivityLabel("mcp", { tool: "context7_resolve_library_id" }),
		"Calling MCP context7_resolve_library_id",
	);
	assert.equal(
		toolActivityLabel("mcp__context7__resolve-library-id", {}),
		"Calling MCP context7/resolve-library-id",
	);
	assert.equal(toolActivityLabel("mcp__docs__search__all", {}), "Calling MCP docs/search__all");
	assert.equal(toolActivityLabel("mcp__", {}), "Calling mcp__");
	assert.equal(toolActivityLabel("codemode", "text('secret script')"), "Running a script");
	assert.equal(toolActivityLabel("codemode", { code: "secret script" }), "Running a script");
	assert.equal(toolActivityLabel("tool_search", { query: "database" }), "Finding tools for database");
	assert.equal(toolActivityLabel("tool_search", {}), "Finding tools");
	assert.equal(toolActivityLabel("ls", { path: "src" }), "Listing src");
	assert.equal(toolActivityLabel("powershell", { command: "Get-ChildItem" }), "Running Get-ChildItem");
	assert.doesNotMatch(
		toolActivityLabel("powershell", { command: "curl --token supersecret\u001b[2J" }),
		/supersecret|\u001b/,
	);
}

function assertElapsedTimeFormatting(): void {
	assert.equal(formatElapsedTime(45_999), "45s");
	assert.equal(formatElapsedTime(83_000), "1m 23s");
	assert.equal(formatElapsedTime(7_920_000), "2h 12m");
}

function assertFinalResponsePrompt(harness: Harness): void {
	const result = emit(harness, "before_agent_start", {
		systemPrompt: "base prompt",
	}) as { systemPrompt: string };
	assert.match(result.systemPrompt, /^base prompt\n\n/);
	assert.match(result.systemPrompt, /self-contained final response/);
	assert.match(result.systemPrompt, /earlier tool-calling turns/);

	const event = {
		systemPrompt: "base prompt",
		systemPromptOptions: { sections: { another_extension: "Keep me" } as Record<string, string> },
	};
	assert.equal(emit(harness, "before_agent_start", event), undefined);
	assert.equal(event.systemPrompt, "base prompt");
	assert.equal(event.systemPromptOptions.sections.another_extension, "Keep me");
	assert.match(event.systemPromptOptions.sections.quiet_activity!, /self-contained final response/);
	const sections = { ...event.systemPromptOptions.sections };
	emit(harness, "before_agent_start", event);
	assert.deepEqual(event.systemPromptOptions.sections, sections);

	// Pi 1.2 sends both user prompts and extension-triggered custom messages
	// through before_agent_start. Neither should lose the quiet instruction.
	for (const starter of [
		{ messageType: "user", prompt: "Do this", images: undefined },
		{ messageType: "custom", message: { role: "custom", customType: "test", content: "Continue" } },
	]) {
		const triggered = {
			...starter,
			systemPrompt: "base prompt",
			systemPromptOptions: { sections: { other: "Keep me" } as Record<string, string> },
		};
		assert.equal(emit(harness, "before_agent_start", triggered), undefined);
		assert.match(triggered.systemPromptOptions.sections.quiet_activity!, /self-contained final response/);
		assert.equal(triggered.systemPromptOptions.sections.other, "Keep me");
		assert.equal(triggered.systemPrompt, "base prompt");
	}

	for (const mode of ["rpc", "json", "print"] as const) {
		harness.ctx.mode = mode;
		emit(harness, "before_agent_start", event);
		assert.deepEqual(event.systemPromptOptions.sections, { another_extension: "Keep me" });
		assert.equal(emit(harness, "before_agent_start", { systemPrompt: "base" }), undefined);
	}
	harness.ctx.mode = "tui";
}

function assertActivityDisplay(harness: Harness): void {
	// Labels without the optional timer retain their previous format.
	void harness.command("timer off", harness.ctx);
	emit(harness, "agent_start");
	assert.equal(harness.state.workingMessage, "Working");
	emit(harness, "after_provider_response", {
		status: 429, headers: { "retry-after": "30" },
	});
	assert.equal(harness.state.workingMessage, "Rate limited, retry after 30s...");
	emit(harness, "before_provider_request");
	assert.equal(harness.state.workingMessage, "Retrying...");
	emit(harness, "after_provider_response", { status: 200, headers: {} });
	assert.equal(harness.state.workingMessage, "Working");

	emit(harness, "tool_execution_start", {
		toolCallId: "read-1",
		toolName: "read",
		args: { path: "abc.ts" },
	});
	assert.equal(harness.state.workingMessage, "Reading abc.ts...");

	emit(harness, "tool_execution_start", {
		toolCallId: "write-1",
		toolName: "write",
		args: { path: "1234.csv" },
	});
	assert.equal(harness.state.workingMessage, "Writing 1234.csv...");

	emit(harness, "tool_execution_start", {
		toolCallId: "mcp-1",
		toolName: "mcp",
		args: { server: "context7", tool: "resolve-library-id" },
	});
	assert.equal(
		harness.state.workingMessage,
		"Calling MCP context7/resolve-library-id...",
	);

	emit(harness, "tool_execution_end", { toolCallId: "mcp-1" });
	assert.equal(harness.state.workingMessage, "Writing 1234.csv...");
	emit(harness, "tool_execution_end", { toolCallId: "write-1" });
	emit(harness, "tool_execution_end", { toolCallId: "read-1" });
	assert.equal(harness.state.workingMessage, "Working");

	// Nested codemode calls emit ordinary execution events with a parent id.
	// Their completion must restore the parent label, not clear the activity.
	emit(harness, "tool_execution_start", {
		toolCallId: "script-1", toolName: "codemode", args: "await tools.read({path: 'abc.ts'})",
	});
	assert.equal(harness.state.workingMessage, "Running a script...");
	const updateScript = (status: string) => emit(harness, "tool_execution_update", {
		toolCallId: "script-1", toolName: "codemode",
		partialResult: { details: { calls: [{ name: "mcp__docs__search", status }] } },
	});
	updateScript("running");
	assert.equal(harness.state.workingMessage, "Connecting to docs...");
	updateScript("error");
	assert.equal(harness.state.workingMessage, "Running a script...");
	emit(harness, "tool_execution_start", {
		toolCallId: "script-1/1", parentToolCallId: "script-1", toolName: "read", args: { path: "abc.ts" },
	});
	assert.equal(harness.state.workingMessage, "Reading abc.ts...");
	emit(harness, "tool_execution_start", {
		toolCallId: "script-1/2", parentToolCallId: "script-1", toolName: "mcp__docs__search", args: {},
	});
	assert.equal(harness.state.workingMessage, "Calling MCP docs/search...");
	emit(harness, "tool_execution_end", { toolCallId: "script-1/2", parentToolCallId: "script-1", durationMs: 200 });
	assert.equal(harness.state.workingMessage, "Reading abc.ts...");
	emit(harness, "tool_execution_end", { toolCallId: "script-1/1", parentToolCallId: "script-1", durationMs: 300 });
	assert.equal(harness.state.workingMessage, "Running a script...");
	emit(harness, "tool_execution_end", { toolCallId: "script-1", durationMs: 500 });
	assert.equal(harness.state.workingMessage, "Working");
	void harness.command("timer on", harness.ctx);
}

function assertLiveTimer(): void {
	mock.timers.enable({ apis: ["Date", "setInterval"], now: 1000 });
	const harness = createHarness();
	const configPath = join(
		process.env.PI_CODING_AGENT_DIR!,
		"extension-data",
		"quiet-activity",
		"config.json",
	);
	const config = () => JSON.parse(readFileSync(configPath, "utf8"));
	let updates = 0;
	const setWorkingMessage = harness.ctx.ui.setWorkingMessage;
	harness.ctx.ui.setWorkingMessage = (message) => {
		updates += 1;
		setWorkingMessage(message);
	};
	function tickWithoutUpdates(ms: number): void {
		const previous = updates;
		mock.timers.tick(ms);
		assert.equal(updates, previous, "stopped timers must not update the UI");
	}
	try {
		emit(harness, "session_start");
		assert.equal(harness.state.workingMessage, "Working");
		tickWithoutUpdates(1000);
		assert.equal(harness.state.workingMessage, "Working");
		emit(harness, "agent_start");
		assert.equal(harness.state.workingMessage, "(0s) Working");
		mock.timers.tick(2000);
		assert.equal(harness.state.workingMessage, "(2s) Working");
		emit(harness, "tool_execution_start", {
			toolCallId: "read-timer",
			toolName: "read",
			args: { path: "abc.ts" },
		});
		mock.timers.tick(1000);
		assert.equal(harness.state.workingMessage, "(3s) Reading abc.ts...");
		emit(harness, "tool_execution_end", { toolCallId: "read-timer" });
		assert.equal(harness.state.workingMessage, "(3s) Working");
		emit(harness, "agent_start");
		mock.timers.tick(1000);
		assert.equal(harness.state.workingMessage, "(4s) Working");

		void harness.command("timer off", harness.ctx);
		assert.equal(config().timerEnabled, false);
		assert.equal(config().enabled, true);
		assert.equal(harness.state.workingMessage, "Working");
		tickWithoutUpdates(1000);
		assert.equal(harness.state.workingMessage, "Working");
		const reloaded = createHarness();
		void reloaded.command("timer status", reloaded.ctx);
		assert.match(reloaded.state.notification!, /timer is off/);
		void harness.command("off", harness.ctx);
		assert.equal(config().timerEnabled, false);
		void harness.command("on", harness.ctx);
		assert.equal(harness.state.workingMessage, "Working");
		void harness.command("timer", harness.ctx);
		assert.equal(harness.state.workingMessage, "(5s) Working");
		assert.equal(config().timerEnabled, true);
		void harness.command("timer toggle", harness.ctx);
		assert.equal(harness.state.workingMessage, "Working");
		void harness.command("timer on", harness.ctx);
		void harness.command("off", harness.ctx);
		tickWithoutUpdates(1000);
		assert.equal(harness.state.workingMessage, undefined);
		void harness.command("on", harness.ctx);
		assert.equal(harness.state.workingMessage, "(6s) Working");
		void harness.command("timer invalid", harness.ctx);
		assert.match(harness.state.notification!, /Usage:/);
		assert.equal(config().timerEnabled, true);

		emit(harness, "agent_settled");
		tickWithoutUpdates(2000);
		assert.equal(harness.state.workingMessage, undefined);
		emit(harness, "agent_start");
		assert.equal(harness.state.workingMessage, "(0s) Working");
		mock.timers.tick(83_000);
		assert.equal(harness.state.workingMessage, "(1m 23s) Working");
		emit(harness, "session_shutdown");
		tickWithoutUpdates(2000);
		assert.equal(harness.state.workingMessage, undefined);
	} finally {
		emit(harness, "session_shutdown");
		mock.timers.reset();
	}
}

function assertCancelledRun(): void {
	mock.timers.enable({ apis: ["Date", "setInterval"], now: 1000 });
	const harness = createHarness();
	try {
		emit(harness, "session_start");
		emit(harness, "agent_start");
		const previous = new AssistantMessageComponent(assistantMessage([{ type: "text", text: "Previous answer" }], "stop"));
		mock.timers.tick(2000);
		emit(harness, "agent_settled", { aborted: false });
		const previousLines = previous.render(100);
		assert.match(previousLines.join("\n"), /^Worked for 2s\n/);

		// Escape during a tool call or before a new assistant message exists.
		emit(harness, "agent_start");
		emit(harness, "tool_execution_start", { toolCallId: "cancelled", toolName: "codemode", args: "secret script" });
		mock.timers.tick(5000);
		emit(harness, "agent_settled", { aborted: true });
		assert.deepEqual(previous.render(100), previousLines, "cancellation must not overwrite the previous answer's elapsed time");
		assert.equal(harness.state.workingMessage, undefined);
		const setWorkingMessage = harness.ctx.ui.setWorkingMessage;
		harness.ctx.ui.setWorkingMessage = () => { throw new Error("cancelled timer must stop"); };
		mock.timers.tick(2000);
		harness.ctx.ui.setWorkingMessage = setWorkingMessage;

		// A new run resets the timer, and Pi's own cancellation notice survives.
		emit(harness, "agent_start");
		assert.equal(harness.state.workingMessage, "(0s) Working");
		const cancelled = new AssistantMessageComponent(assistantMessage([], "aborted"));
		mock.timers.tick(1000);
		emit(harness, "agent_settled", { aborted: true });
		assert.match(cancelled.render(100).join("\n"), /Operation aborted/);
		assert.doesNotMatch(cancelled.render(100).join("\n"), /Worked for/);
		emit(harness, "agent_start");
		const next = new AssistantMessageComponent(assistantMessage([{ type: "text", text: "Next answer" }], "stop"));
		mock.timers.tick(3000);
		emit(harness, "agent_settled", { aborted: false });
		assert.match(next.render(100).join("\n"), /^Worked for 3s\n/);
		assert.deepEqual(previous.render(100), previousLines);
	} finally {
		emit(harness, "session_shutdown");
		mock.timers.reset();
	}
}

function assistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "test",
		provider: "test",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function toolComponent(toolCallId: string): ToolExecutionComponent {
	return new ToolExecutionComponent(
		"smoke_tool",
		toolCallId,
		{},
		undefined,
		undefined,
		{ requestRender() {} } as never,
		process.cwd(),
	);
}

function renderText(component: AssistantMessageComponent): string {
	return component.render(100).join("\n");
}

function assertLiveView(): void {
	mock.timers.enable({ apis: ["Date", "setInterval"], now: 1000 });
	const harness = createHarness();
	try {
		emit(harness, "session_start");
		const earlier = new AssistantMessageComponent(assistantMessage([
			{ type: "text", text: "earlier narration" },
			{ type: "toolCall", id: "earlier-call", name: "smoke_tool", arguments: {} },
		], "toolUse"));
		const earlierTool = toolComponent("earlier-call");
		void harness.command("live on", harness.ctx);
		mock.timers.tick(1000);

		// The current run renders like Pi's normal transcript; earlier runs stay hidden.
		emit(harness, "agent_start");
		const narrationMessage = assistantMessage([
			{ type: "thinking", thinking: "live thought" },
			{ type: "text", text: "live narration" },
			{ type: "toolCall", id: "live-call", name: "smoke_tool", arguments: {} },
		], "toolUse");
		const narration = new AssistantMessageComponent();
		narration.updateContent(narrationMessage, true);
		const liveTool = toolComponent("live-call");
		assert.match(renderText(narration), /live thought[\s\S]*live narration/);
		assert(liveTool.render(100).length > 0);
		assert.deepEqual(earlier.render(100), []);
		assert.deepEqual(earlierTool.render(100), []);
		narration.updateContent(narrationMessage, false);

		const answerMessage = assistantMessage([
			{ type: "thinking", thinking: "answer thought" },
			{ type: "text", text: "live answer" },
		], "stop");
		const answer = new AssistantMessageComponent();
		answer.updateContent(answerMessage, true);
		assert.match(renderText(answer), /live answer/);
		answer.updateContent(answerMessage, false);

		// Completion folds the run down to the elapsed line and the answer.
		mock.timers.tick(5000);
		emit(harness, "agent_end", { messages: [narrationMessage, answerMessage] });
		emit(harness, "agent_settled", { aborted: false });
		assert.deepEqual(narration.render(100), []);
		assert.deepEqual(liveTool.render(100), []);
		assert.match(renderText(answer), /^Worked for 5s\n[\s\S]*live answer/);
		assert.doesNotMatch(renderText(answer), /answer thought/);

		// Cancelled and failed runs stay expanded until a later run completes.
		emit(harness, "agent_start");
		const cancelled = new AssistantMessageComponent(assistantMessage([
			{ type: "text", text: "cancelled narration" },
			{ type: "toolCall", id: "cancelled-call", name: "smoke_tool", arguments: {} },
		], "toolUse"));
		const cancelledTool = toolComponent("cancelled-call");
		emit(harness, "agent_settled", { aborted: true });
		emit(harness, "agent_start");
		const failedMessage = assistantMessage([], "error");
		const failed = new AssistantMessageComponent(failedMessage);
		emit(harness, "agent_end", { messages: [failedMessage] });
		emit(harness, "agent_settled", { aborted: false });
		assert.match(renderText(cancelled), /cancelled narration/);
		assert(cancelledTool.render(100).length > 0);
		assert.match(renderText(failed), /Error:/);

		emit(harness, "agent_start");
		const nextMessage = assistantMessage([{ type: "text", text: "next answer" }], "stop");
		const next = new AssistantMessageComponent(nextMessage);
		emit(harness, "agent_end", { messages: [nextMessage] });
		emit(harness, "agent_settled", { aborted: false });
		assert.deepEqual(cancelled.render(100), []);
		assert.deepEqual(cancelledTool.render(100), []);
		assert.match(renderText(failed), /Error:/);
		assert.match(renderText(next), /^Worked for 0s\n[\s\S]*next answer/);
	} finally {
		void harness.command("live off", harness.ctx);
		emit(harness, "session_shutdown");
		mock.timers.reset();
	}
}

function assertQuietRendering(): RenderFixture {
	const finalMessage = assistantMessage(
		[
			{ type: "text", text: "full response first paragraph" },
			{ type: "thinking", thinking: "secret process" },
			{ type: "text", text: "final answer" },
		],
		"stop",
	);
	const processMessage = assistantMessage(
		[
			{ type: "text", text: "intermediate narration" },
			{ type: "toolCall", id: "call-1", name: "smoke_tool", arguments: {} },
		],
		"toolUse",
	);

	const final = new AssistantMessageComponent(finalMessage);
	const finalRendered = final.render(100).join("\n");
	assert.match(finalRendered, /full response first paragraph/);
	assert.match(finalRendered, /final answer/);
	assert.doesNotMatch(finalRendered, /secret process/);
	// Pi 1.0 rebuilds content on invalidation, thinking visibility, and padding
	// changes. Quiet mode must keep the original message for normal rendering.
	for (const padding of [0, 1]) {
		final.setOutputPad(padding);
		for (const hideThinking of [true, false]) {
			final.setHideThinkingBlock(hideThinking);
			final.invalidate();
			for (const width of [24, 100]) {
				const rendered = final.render(width).join("\n");
				assert.match(rendered, /final answer/);
				assert.doesNotMatch(rendered, /secret process|Thinking\.\.\./);
			}
		}
	}
	assert(finalMessage.content.some((part) => part.type === "thinking"));
	final.updateContent(finalMessage, true);
	final.invalidate();
	assert.deepEqual(final.render(100), []);
	final.updateContent(finalMessage, false);

	const processComponent = new AssistantMessageComponent(processMessage);
	assert.deepEqual(processComponent.render(100), []);
	const tool = toolComponent("call-1");
	assert.deepEqual(tool.render(100), []);
	return { final, finalMessage, process: processComponent, tool };
}

function assertToggle(harness: Harness, fixture: RenderFixture): void {
	harness.toggle(harness.ctx);
	assert.equal(harness.state.notification, undefined);
	const event = {
		systemPromptOptions: { sections: { quiet_activity: "old instruction", other: "Keep" } },
	};
	assert.equal(emit(harness, "before_agent_start", event), undefined);
	assert.deepEqual(event.systemPromptOptions.sections, { other: "Keep" });
	assert.equal(
		emit(harness, "before_agent_start", { systemPrompt: "base prompt" }),
		undefined,
	);
	assert(fixture.process.render(100).length > 0);
	assert(fixture.tool.render(100).length > 0);
	assert.match(fixture.final.render(100).join("\n"), /secret process/);

	harness.toggle(harness.ctx);
	assert.equal(harness.state.notification, undefined);
	assert.deepEqual(fixture.tool.render(100), []);

	for (const args of ["off", "on", "toggle", ""]) {
		void harness.command(args, harness.ctx);
		assert.equal(harness.state.notification, undefined);
	}
	void harness.command("status", harness.ctx);
	assert.match(harness.state.notification!, /Quiet activity is enabled/);
}

function assertReloadRestoresElapsed(fixture: RenderFixture): void {
	// Pi rebuilds transcript components after shutdown and before the reloaded
	// extension receives session_start.
	const restoredFinal = new AssistantMessageComponent(fixture.finalMessage);
	const reloaded = createHarness();
	emit(reloaded, "session_start", { reason: "reload" });
	assert.match(restoredFinal.render(100).join("\n"), /^Worked for 1m 23s\n/);
	emit(reloaded, "session_shutdown", { reason: "reload" });
}

function assertNonTuiLifecycle(): void {
	const originalRender = AssistantMessageComponent.prototype.render;
	const originalUpdate = AssistantMessageComponent.prototype.updateContent;
	const originalToolRender = ToolExecutionComponent.prototype.render;

	for (const mode of ["rpc", "json", "print"] as const) {
		const harness = createHarness();
		harness.ctx.mode = mode;
		harness.ctx.ui.theme.fg = () => {
			throw new Error(`must not style terminal output in ${mode} mode`);
		};
		harness.ctx.ui.setWorkingMessage = () => {
			throw new Error(`must not change the working indicator in ${mode} mode`);
		};
		harness.ctx.ui.setWorkingVisible = () => {
			throw new Error(`must not change the working indicator in ${mode} mode`);
		};
		emit(harness, "session_start");
		emit(harness, "agent_start");
		emit(harness, "tool_execution_start", {
			toolCallId: "read-1",
			toolName: "read",
			args: { path: "abc.ts" },
		});
		emit(harness, "tool_execution_end", { toolCallId: "read-1" });
		emit(harness, "agent_settled");
		assert.equal(AssistantMessageComponent.prototype.render, originalRender);
		assert.equal(AssistantMessageComponent.prototype.updateContent, originalUpdate);
		assert.equal(ToolExecutionComponent.prototype.render, originalToolRender);
		emit(harness, "session_shutdown");
	}
}

export default function smokeTest(_pi: ExtensionAPI): void {
	initTheme();
	assertNonTuiLifecycle();
	assertSafeActivityLabels();
	assertElapsedTimeFormatting();
	assertLiveTimer();
	assertCancelledRun();
	assertLiveView();
	const harness = createHarness();
	emit(harness, "session_start");
	assertActivityDisplay(harness);
	assertFinalResponsePrompt(harness);
	const fixture = assertQuietRendering();
	const now = Date.now;
	try {
		Date.now = () => now() + 83_000;
		// Pi can start another low-level run before the final settled event.
		emit(harness, "agent_start");
		emit(harness, "agent_settled");
		assert.match(fixture.final.render(100).join("\n"), /^Worked for 1m 23s\n/);
	} finally {
		Date.now = now;
	}
	assertToggle(harness, fixture);
	emit(harness, "session_shutdown", { reason: "reload" });
	assert(fixture.tool.render(100).length > 0);
	assert.doesNotMatch(fixture.final.render(100).join("\n"), /^Worked for /);
	assertReloadRestoresElapsed(fixture);
}
