/**
 * Fork (`advisor.holdFinalAnswer`): a focus round trip must not lose a held
 * draft or a draft sent back for a rewrite. A parked view comes back without
 * the hold controller's state, and a repair replay reuses parked blocks, so
 * an open hold refuses the park and a reviewed block is never reused.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { AdvisorMessageDetails } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const text = (value: string) => ({ type: "text" as const, text: value });
const user = (value: string, timestamp: number) =>
	({ role: "user", content: [text(value)], timestamp }) as unknown as AgentMessage;
const reply = (value: string, timestamp: number): AssistantMessage => ({
	role: "assistant",
	content: [text(value)],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-test",
	stopReason: "stop",
	usage,
	timestamp,
});
const rewriteRequest = (timestamp: number): AgentMessage => {
	const details: AdvisorMessageDetails = {
		notes: [{ note: "fix the answer", severity: "blocker" }],
		revisedHeldAnswer: true,
	};
	return {
		role: "custom",
		customType: "advisor",
		content: "Advisor:\n- [blocker] fix the answer",
		display: true,
		attribution: "agent",
		timestamp,
		details,
	} as AgentMessage;
};

function makeSession(messages: AgentMessage[], streaming: boolean) {
	let listener: ((event: AgentSessionEvent) => Promise<void> | void) | undefined;
	const state = { streaming, runActive: streaming, holdActive: streaming };
	const holds = new Map<AgentMessage, "held" | "revised">();
	const stub = {
		get isStreaming() {
			return state.streaming;
		},
		get isRunActive() {
			return state.runActive;
		},
		retryAttempt: 0,
		get messages() {
			return messages;
		},
		modelMentions: [],
		agent: { state: { streamMessage: null }, getPendingToolResults: () => [] },
		subscribe(next: (event: AgentSessionEvent) => Promise<void> | void) {
			listener = next;
			return () => {
				if (listener === next) listener = undefined;
			};
		},
		async settleInFlightMessagePersistence() {},
		buildTranscriptSessionContext: () => ({ messages }) as SessionContext,
		getToolByName: () => undefined,
		activeToolExecutionUpdates: () => [],
		getAsyncJobSnapshot: () => ({ running: [] }),
		hasBuiltInTool: () => true,
		requests: new RequestMonitor(),
		sessionManager: {
			getCwd: () => process.cwd(),
			getEntries: () => messages,
			getEntriesView: () => messages,
			getLeafId: () => null,
			getSessionId: () => "fixture",
			bodyRevision: 0,
			getConversationTip: () => undefined,
		},
		isAdvisorAnswerHoldActive: () => state.holdActive,
		getAdvisorAnswerHold: (message: AgentMessage) => holds.get(message),
	};
	return {
		session: stub as unknown as AgentSession,
		state,
		holds,
		emit: async (event: AgentSessionEvent) => {
			await listener?.(event);
		},
	};
}

const cleanups: (() => void)[] = [];

async function createFixture(messages: AgentMessage[]) {
	const main = makeSession(messages, true);
	const worker = makeSession([], false);
	const registry = new AgentRegistry();
	registry.register({
		id: "Worker",
		displayName: "Worker",
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: worker.session,
		status: "running",
	});
	const lifecycle = new AgentLifecycleManager(registry);
	const ctx = createInteractiveModeContext({ session: main.session, initialChatRendered: false });
	ctx.clearTransientSessionUi = () => {
		ctx.hud.queue.groups.set([]);
		ctx.pendingTools.clear();
		ctx.streaming = undefined;
		ctx.streamingMessage = undefined;
	};
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
	ctx.renderSessionContext = helpers.renderSessionContext.bind(helpers);
	ctx.renderSessionContextIncrementally = helpers.renderSessionContextIncrementally.bind(helpers);
	ctx.renderInitialMessages = helpers.renderInitialMessages.bind(helpers);
	ctx.parkView = helpers.parkView.bind(helpers);
	const eventController = new EventController(ctx);
	ctx.eventController = eventController;
	const focus = new SessionFocusController(ctx, registry, () => lifecycle);
	Object.defineProperty(ctx, "viewSession", { configurable: true, get: () => focus.target ?? ctx.session });
	ctx.unsubscribe = ctx.session.subscribe(event => eventController.handleEvent(event));
	cleanups.push(() => {
		focus.dispose();
		ctx.unsubscribe?.();
		ctx.eventController.dispose();
	});
	await ctx.renderInitialMessages();
	return { ctx, focus, main };
}

const count = (ctx: InteractiveModeContext, needle: string) =>
	renderTranscript(ctx).join("\n").split(needle).length - 1;

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

afterAll(() => {
	resetSettingsForTest();
});

describe("held answers across a focus round trip", () => {
	it("still shows a held draft when its review releases it after focus returns", async () => {
		const messages = [user("QUESTION", 1)];
		const { ctx, focus, main } = await createFixture(messages);
		const draft = reply("HELD_DRAFT_TEXT", 2);
		await main.emit({ type: "message_start", message: draft });
		await main.emit({ type: "message_end", message: draft });
		messages.push(draft);
		main.holds.set(draft, "held");
		expect(count(ctx, "HELD_DRAFT_TEXT")).toBe(0);

		await focus.focusAgent("Worker");
		await focus.unfocus();
		expect(count(ctx, "HELD_DRAFT_TEXT")).toBe(0);

		main.holds.delete(draft);
		await main.emit({ type: "advisor_answer_review", state: "released" });
		expect(count(ctx, "HELD_DRAFT_TEXT")).toBe(1);
	});

	it("keeps the draft collapsed on return between the review and a delayed rewrite", async () => {
		const messages = [user("QUESTION", 1)];
		const { ctx, focus, main } = await createFixture(messages);
		const draft = reply("WAITING_DRAFT", 2);
		await main.emit({ type: "message_start", message: draft });
		await main.emit({ type: "message_end", message: draft });
		await main.emit({ type: "advisor_answer_review", state: "revised" });
		main.holds.set(draft, "revised");
		messages.push(draft);
		await focus.focusAgent("Worker");
		main.state.streaming = false;
		await focus.unfocus();
		expect(count(ctx, "WAITING_DRAFT")).toBe(0);
		main.state.runActive = false;
		await main.emit({ type: "agent_end", messages: [] });
		expect(count(ctx, "WAITING_DRAFT")).toBe(1);
	});

	it("shows a sent-back draft in full when its rewrite ended without an answer while focus was away", async () => {
		const messages = [user("QUESTION", 1)];
		const { ctx, focus, main } = await createFixture(messages);
		const draft = reply("SENT_BACK_DRAFT", 2);
		await main.emit({ type: "message_start", message: draft });
		await main.emit({ type: "message_end", message: draft });
		await main.emit({ type: "advisor_answer_review", state: "revised" });
		messages.push(draft, rewriteRequest(3));
		expect(count(ctx, "SENT_BACK_DRAFT")).toBe(0);

		await focus.focusAgent("Worker");
		main.state.streaming = false;
		main.state.runActive = false;
		await focus.unfocus();
		expect(count(ctx, "SENT_BACK_DRAFT")).toBe(1);
	});
});
