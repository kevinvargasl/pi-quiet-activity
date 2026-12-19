import type {
	AfterProviderResponseEvent,
	ExtensionContext,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { shorten, toolActivityLabel } from "./labels.ts";
import { formatElapsedTime } from "./timer.ts";

export interface ActivityDisplay {
	reset(ctx: ExtensionContext, startedAt?: number): void;
	clear(ctx: ExtensionContext): void;
	response(event: AfterProviderResponseEvent, ctx: ExtensionContext): void;
	retry(ctx: ExtensionContext): void;
	connection(id: string, server: string | undefined, ctx: ExtensionContext): void;
	start(event: ToolExecutionStartEvent, ctx: ExtensionContext): void;
	end(event: ToolExecutionEndEvent, ctx: ExtensionContext): void;
	refresh(ctx: ExtensionContext): void;
	restore(ctx: ExtensionContext): void;
}

export function createActivityDisplay(
	isEnabled: () => boolean,
	isTimerEnabled: () => boolean,
): ActivityDisplay {
	const active = new Map<string, string>();
	let provider: string | undefined;
	let startedAt: number | undefined;
	let interval: ReturnType<typeof setInterval> | undefined;

	function stopTimer(): void {
		if (interval !== undefined) clearInterval(interval);
		interval = undefined;
	}

	function text(): string {
		const activity = Array.from(active.values()).at(-1) ?? provider;
		let label = "Working";
		if (activity) {
			label = activity.endsWith("...") ? activity : `${activity}...`;
		}
		return isTimerEnabled() && startedAt !== undefined
			? `(${formatElapsedTime(Date.now() - startedAt)}) ${label}`
			: label;
	}

	function refresh(ctx: ExtensionContext): void {
		const shouldTick =
			ctx.mode === "tui" &&
			isEnabled() &&
			isTimerEnabled() &&
			startedAt !== undefined;
		if (!shouldTick) {
			stopTimer();
		} else if (interval === undefined) {
			interval = setInterval(() => refresh(ctx), 1000);
			interval.unref();
		}
		if (ctx.mode !== "tui") return;
		ctx.ui.setWorkingMessage(isEnabled() ? text() : undefined);
		ctx.ui.setWorkingVisible(true);
	}

	return {
		reset(ctx, runStartedAt) {
			if (runStartedAt === undefined) provider = undefined;
			stopTimer();
			startedAt = runStartedAt;
			active.clear();
			refresh(ctx);
		},
		clear(ctx) {
			provider = undefined;
			active.clear();
			startedAt = undefined;
			stopTimer();
			if (ctx.mode === "tui") ctx.ui.setWorkingMessage();
		},
		response({ status, headers }, ctx) {
			if (startedAt === undefined) return;
			let label: string | undefined;
			if (status === 429) label = "Rate limited";
			else if (status >= 500) label = `Provider error (HTTP ${status})`;
			const delay = headers["retry-after"];
			if (label && delay) {
				const seconds = /^\d+$/.test(delay)
					? Number(delay)
					: Math.ceil((Date.parse(delay) - Date.now()) / 1000);
				if (seconds > 0) label += `, retry after ${seconds}s`;
			}
			if (provider === label) return;
			provider = label;
			refresh(ctx);
		},
		retry(ctx) {
			if (!provider || provider === "Retrying") return;
			provider = "Retrying";
			refresh(ctx);
		},
		connection(id, server, ctx) {
			const label = server
				? `Connecting to ${shorten(server)}`
				: toolActivityLabel("codemode", {});
			if (!active.has(id) || active.get(id) === label) return;
			active.set(id, label);
			refresh(ctx);
		},
		start(event, ctx) {
			active.delete(event.toolCallId);
			active.set(event.toolCallId, toolActivityLabel(event.toolName, event.args));
			refresh(ctx);
		},
		end(event, ctx) {
			active.delete(event.toolCallId);
			refresh(ctx);
		},
		refresh,
		restore(ctx) {
			provider = undefined;
			active.clear();
			startedAt = undefined;
			stopTimer();
			if (ctx.mode !== "tui") return;
			ctx.ui.setWorkingMessage();
			ctx.ui.setWorkingVisible(true);
		},
	};
}
