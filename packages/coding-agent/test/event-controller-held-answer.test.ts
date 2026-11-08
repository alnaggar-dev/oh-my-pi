import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, Usage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { AssistantView, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import type { AdvisorMessageDetails } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { cfgSpeechEnabled, cfgSpeechMode } from "@oh-my-pi/pi-coding-agent/tts/settings";
import { vocalizer } from "@oh-my-pi/pi-coding-agent/tts/vocalizer";
import { REVISED_HELD_ANSWER_LABEL } from "../src/ui/transcript/messages/assistant-message";
import { isSettled } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { initTheme } from "../src/ui/theme/service";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { blockText, transcriptText } from "./helpers/transcript-text";

const ANSWER = "HELD FINAL ANSWER BODY";
const THOUGHT = "PRIVATE REASONING TRACE";

function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		stopReason,
		usage: zeroUsage(),
		timestamp: 1,
	};
}

function advisorCard(revisedHeldAnswer: boolean): AgentMessage {
	const details: AdvisorMessageDetails = { notes: [{ note: "fix the answer", severity: "blocker" }] };
	if (revisedHeldAnswer) details.revisedHeldAnswer = true;
	return {
		role: "custom",
		customType: "advisor",
		content: "Advisor:\n- [blocker] fix the answer",
		display: true,
		attribution: "agent",
		timestamp: 2,
		details,
	} as AgentMessage;
}

type AnswerHold = "held" | "revised" | undefined;

function createFixture(holdActive: boolean, answerHold: (message: AgentMessage) => AnswerHold = () => undefined) {
	const ctx = createInteractiveModeContext({
		session: {
			isStreaming: true,
			isRunActive: true,
			isAdvisorAnswerHoldActive: () => holdActive,
			getAdvisorAnswerHold: answerHold,
			requests: new RequestMonitor(),
		},
		lastAssistantUsage: zeroUsage(),
	});
	const controller = new EventController(ctx);
	ctx.eventController = controller;
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
	/** The run stops streaming, so the next `agent_end` is its terminal settle. */
	const stopStreaming = () => {
		// The context's session stub keeps `isStreaming` as a plain writable field.
		const sessionStub: { isStreaming: boolean; isRunActive: boolean } = ctx.session;
		sessionStub.isStreaming = false;
		sessionStub.isRunActive = false;
	};
	return { controller, ctx, helpers, stopStreaming };
}

/** Clear and replay committed messages, as `rebuildChatFromMessages` / `renderInitialMessages` do. */
function rebuild(helpers: UiHelpers, ctx: InteractiveModeContext, messages: AgentMessage[]): void {
	ctx.shell.transcript.clear();
	helpers.renderSessionContext({ messages, models: {}, injectedTtsrRules: [], mode: "none" });
}

async function streamFinalAnswer(
	controller: EventController,
	final: AssistantMessage,
	text: string = ANSWER,
): Promise<void> {
	await controller.handleEvent({ type: "message_start", message: assistantMessage([]) } as AgentSessionEvent);
	await controller.handleEvent({
		type: "message_update",
		message: final,
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text, partial: final },
	} as AgentSessionEvent);
	await controller.handleEvent({ type: "message_end", message: final } as AgentSessionEvent);
}

function textDelta(message: AssistantMessage, delta: string): AgentSessionEvent {
	return {
		type: "message_update",
		message,
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: message },
	} as AgentSessionEvent;
}

function review(state: "reviewing" | "released" | "revised"): AgentSessionEvent {
	return { type: "advisor_answer_review", state };
}

const AGENT_END: AgentSessionEvent = { type: "agent_end", messages: [] };

function rendered(ctx: InteractiveModeContext): string {
	return transcriptText(ctx.shell, 120);
}

function assistantViews(ctx: InteractiveModeContext): AssistantView[] {
	return ctx.shell.transcript.blocks().flatMap(block => {
		const entry = ctx.transcriptEntry(block);
		return entry?.kind === "assistant" ? [entry.view] : [];
	});
}

/** The view's non-blank terminal rows, trimmed. */
function viewLines(view: AssistantView): string[] {
	return blockText(view.block)
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean);
}

/** Whether the view's block may move into scrollback (settling runs in a microtask). */
async function settled(view: AssistantView): Promise<boolean> {
	await Promise.resolve();
	return isSettled(view.block.node);
}

/** Enable speech in `mode` and record every text the controller hands the vocalizer. */
function recordSpeech(mode: "assistant" | "all" | "yield"): () => string[] {
	cfgSpeechEnabled.set(settings, true);
	cfgSpeechMode.set(settings, mode);
	const spoken: string[] = [];
	vi.spyOn(vocalizer, "pushDelta").mockImplementation(text => {
		spoken.push(text);
	});
	vi.spyOn(vocalizer, "speak").mockImplementation(text => {
		spoken.push(text);
	});
	vi.spyOn(vocalizer, "flush").mockImplementation(() => {});
	return () => spoken;
}

describe("EventController advisor.holdFinalAnswer", () => {
	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.smoothStreaming": false } });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	it("keeps a held final answer off screen and unsettled until the review releases it", async () => {
		const { controller, ctx } = createFixture(true);
		const final = assistantMessage([
			{ type: "thinking", thinking: THOUGHT },
			{ type: "text", text: ANSWER },
		]);

		await streamFinalAnswer(controller, final);

		const [held] = assistantViews(ctx);
		expect(rendered(ctx)).not.toContain(ANSWER);
		expect(rendered(ctx)).toContain(THOUGHT);
		expect(await settled(held!)).toBe(false);

		await controller.handleEvent(review("released"));

		expect(rendered(ctx)).toContain(ANSWER);
		expect(await settled(held!)).toBe(true);
		expect(ctx.setWorkingMessage).toHaveBeenLastCalledWith();
	});

	it("names the held answer's review on the working row, then the advisor wait once a time limit shows it", async () => {
		const { controller, ctx } = createFixture(true);
		await streamFinalAnswer(controller, assistantMessage([{ type: "text", text: ANSWER }]));
		await controller.handleEvent(review("reviewing"));
		await controller.handleEvent({ type: "advisor_catchup_start", advisors: ["verifier"] });

		expect(ctx.setWorkingMessage).toHaveBeenLastCalledWith(expect.stringContaining("/advisor show"));

		// `advisor.holdFinalAnswerTimeout` shows the answer while the review goes on.
		await controller.handleEvent(review("released"));

		expect(rendered(ctx)).toContain(ANSWER);
		expect(ctx.setWorkingMessage).toHaveBeenLastCalledWith("Waiting for review by advisor verifier");
	});

	it("reports no stable rows while a held reply streams its thinking", async () => {
		const { controller, ctx } = createFixture(true);
		const thinking = assistantMessage([{ type: "thinking", thinking: `${THOUGHT}\n\nMORE REASONING\n\nSTILL MORE` }]);
		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) } as AgentSessionEvent);
		await controller.handleEvent({
			type: "message_update",
			message: thinking,
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "STILL MORE", partial: thinking },
		} as AgentSessionEvent);

		const [held] = assistantViews(ctx);
		const env = staticEnvironment(loadThemeSync("dark"), { now: 0 });
		expect(blockText(held!.block)).toContain(THOUGHT);
		expect(paintNode(env, held!.block.node, 120).stable ?? 0).toBe(0);
	});

	it("speaks a held answer once, only after the review releases it", async () => {
		const spoken = recordSpeech("assistant");
		const { controller } = createFixture(true);
		await streamFinalAnswer(controller, assistantMessage([{ type: "text", text: ANSWER }]));
		await controller.handleEvent(review("reviewing"));

		expect(spoken()).toEqual([]);

		await controller.handleEvent(review("released"));
		await controller.handleEvent(AGENT_END);

		expect(spoken()).toEqual([ANSWER]);
	});

	it("shows a still-held answer when its loop pauses while background work keeps the run open", async () => {
		const { controller, ctx } = createFixture(true);
		await streamFinalAnswer(controller, assistantMessage([{ type: "text", text: ANSWER }]));

		expect(rendered(ctx)).not.toContain(ANSWER);

		await controller.handleEvent({ type: "agent_pause", messages: [], yielded: true, awaiting: true });

		expect(rendered(ctx)).toContain(ANSWER);
		expect(await settled(assistantViews(ctx)[0]!)).toBe(true);
	});

	it("withholds a held answer's deltas that arrive before its queued message_start is handled", async () => {
		const spoken = recordSpeech("assistant");
		const { controller, ctx } = createFixture(true);
		const final = assistantMessage([{ type: "text", text: ANSWER }]);
		// An in-flight handler run queues the following events behind it.
		ctx.isInitialized = false;
		const initGate = Promise.withResolvers<void>();
		ctx.init = vi.fn(async () => {
			ctx.isInitialized = true;
			await initGate.promise;
		});
		const inFlight = controller.dispatchSessionEvent({ type: "turn_start" });
		const started = controller.dispatchSessionEvent({ type: "message_start", message: assistantMessage([]) });
		void controller.dispatchSessionEvent({
			type: "message_update",
			message: final,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: ANSWER, partial: final },
		});

		expect(spoken()).toEqual([]);

		initGate.resolve();
		await inFlight;
		await started;
		await controller.dispatchSessionEvent({ type: "message_end", message: final });
		expect(spoken()).toEqual([]);

		await controller.dispatchSessionEvent(review("released"));
		expect(spoken()).toEqual([ANSWER]);
	});

	it("never speaks a held draft the review replaces", async () => {
		const spoken = recordSpeech("all");
		const { controller } = createFixture(true);
		const final = assistantMessage([{ type: "text", text: ANSWER }]);
		await streamFinalAnswer(controller, final);
		await controller.handleEvent({ type: "turn_end", message: final, toolResults: [] } as AgentSessionEvent);

		await controller.handleEvent(review("revised"));
		await controller.handleEvent(AGENT_END);

		expect(spoken()).toEqual([]);
	});

	it("speaks a held answer in yield mode at release instead of at turn end", async () => {
		const spoken = recordSpeech("yield");
		const { controller } = createFixture(true);
		const final = assistantMessage([{ type: "text", text: ANSWER }]);
		await streamFinalAnswer(controller, final);
		await controller.handleEvent({ type: "turn_end", message: final, toolResults: [] } as AgentSessionEvent);

		expect(spoken()).toEqual([]);

		await controller.handleEvent(review("released"));

		expect(spoken()).toEqual([ANSWER]);
	});

	// A focus switch resets the view, then restores the reply still streaming.
	// The restored hold owes speech the whole answer, the part streamed before
	// the switch included.
	it("speaks the whole held answer once when a focus resync restores its stream", async () => {
		const spoken = recordSpeech("assistant");
		const { controller } = createFixture(true);
		const partial = assistantMessage([{ type: "text", text: "FIRST HALF. " }]);
		const final = assistantMessage([{ type: "text", text: "FIRST HALF. SECOND HALF." }]);
		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
		await controller.handleEvent(textDelta(partial, "FIRST HALF. "));

		// As SessionFocusController does on attach: reset, then open the reply
		// from the next update's snapshot, which already holds that update's delta.
		controller.resetTranscriptAnchors();
		await controller.handleEvent({ type: "message_start", message: final });
		await controller.handleEvent(textDelta(final, "SECOND HALF."));
		await controller.handleEvent({ type: "message_end", message: final });
		expect(spoken()).toEqual([]);

		await controller.handleEvent(review("released"));

		expect(spoken()).toEqual(["FIRST HALF. SECOND HALF."]);
	});

	it("collapses a held answer to one dim line when the review steers a rewrite", async () => {
		const { controller, ctx } = createFixture(true);
		await streamFinalAnswer(controller, assistantMessage([{ type: "text", text: ANSWER }]));

		await controller.handleEvent(review("revised"));

		const [revised] = assistantViews(ctx);
		expect(viewLines(revised!)).toEqual([REVISED_HELD_ANSWER_LABEL]);
		expect(rendered(ctx)).not.toContain(ANSWER);
		expect(await settled(revised!)).toBe(true);

		// The error expansion (Ctrl+O) shows the draft under its label.
		revised!.errorExpanded.set(true);
		expect(viewLines(revised!)).toEqual([REVISED_HELD_ANSWER_LABEL, ANSWER]);
	});

	it("applies a review outcome that lands before the held answer's message_end", async () => {
		const { controller, ctx } = createFixture(true);
		const final = assistantMessage([{ type: "text", text: ANSWER }]);
		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) } as AgentSessionEvent);
		await controller.handleEvent({
			type: "message_update",
			message: final,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: ANSWER, partial: final },
		} as AgentSessionEvent);

		await controller.handleEvent(review("released"));
		expect(rendered(ctx)).not.toContain(ANSWER);

		await controller.handleEvent({ type: "message_end", message: final } as AgentSessionEvent);
		expect(rendered(ctx)).toContain(ANSWER);
		expect(await settled(assistantViews(ctx)[0]!)).toBe(true);
	});

	it("reveals a held message once it gains a tool call", async () => {
		const { controller, ctx } = createFixture(true);
		const toolCall: ToolCall = { type: "toolCall", id: "toolu_held_probe", name: "held_probe", arguments: {} };
		const withText = assistantMessage([{ type: "text", text: ANSWER }]);
		const withTool = assistantMessage([{ type: "text", text: ANSWER }, toolCall]);
		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) } as AgentSessionEvent);
		await controller.handleEvent({
			type: "message_update",
			message: withText,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: ANSWER, partial: withText },
		} as AgentSessionEvent);
		expect(rendered(ctx)).not.toContain(ANSWER);

		await controller.handleEvent({
			type: "message_update",
			message: withTool,
			assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall, partial: withTool },
		} as AgentSessionEvent);

		expect(rendered(ctx)).toContain(ANSWER);
		expect(await settled(assistantViews(ctx)[0]!)).toBe(true);
	});

	it("speaks a held message that gains a tool call as a working message", async () => {
		const spoken = recordSpeech("assistant");
		const { controller } = createFixture(true);
		const toolCall: ToolCall = { type: "toolCall", id: "toolu_held_speech", name: "held_probe", arguments: {} };
		const withText = assistantMessage([{ type: "text", text: ANSWER }]);
		const withTool = assistantMessage([{ type: "text", text: ANSWER }, toolCall], "toolUse");
		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) } as AgentSessionEvent);
		await controller.handleEvent({
			type: "message_update",
			message: withText,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: ANSWER, partial: withText },
		} as AgentSessionEvent);
		expect(spoken()).toEqual([]);

		await controller.handleEvent({
			type: "message_update",
			message: withTool,
			assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall, partial: withTool },
		} as AgentSessionEvent);
		await controller.handleEvent({ type: "message_end", message: withTool } as AgentSessionEvent);

		expect(spoken()).toEqual([ANSWER]);
	});

	it("renders and settles normally while the hold is inactive", async () => {
		const { controller, ctx } = createFixture(false);
		await streamFinalAnswer(controller, assistantMessage([{ type: "text", text: ANSWER }]));

		expect(rendered(ctx)).toContain(ANSWER);
		expect(await settled(assistantViews(ctx)[0]!)).toBe(true);
		expect(ctx.setWorkingMessage).not.toHaveBeenCalled();
	});

	it("collapses a rebuilt draft whose rewrite request card is followed by the rewrite's answer", () => {
		const { ctx, helpers } = createFixture(false);
		const draft = assistantMessage([{ type: "text", text: ANSWER }]);
		const rewrite = assistantMessage([{ type: "text", text: "REWRITTEN ANSWER" }]);

		rebuild(helpers, ctx, [draft, advisorCard(true), rewrite]);

		const text = rendered(ctx);
		expect(text).toContain(REVISED_HELD_ANSWER_LABEL);
		expect(text).not.toContain(ANSWER);
		expect(text).toContain("REWRITTEN ANSWER");
	});

	it("rebuilds a draft in full when its rewrite ended without an answer", () => {
		const { ctx, helpers, stopStreaming } = createFixture(false);
		stopStreaming();
		const draft = assistantMessage([{ type: "text", text: ANSWER }]);
		const stopped = assistantMessage([{ type: "text", text: "partial rewrite" }], "aborted");

		rebuild(helpers, ctx, [draft, advisorCard(true), stopped]);

		expect(rendered(ctx)).toContain(ANSWER);
		expect(rendered(ctx)).not.toContain(REVISED_HELD_ANSWER_LABEL);
	});

	it.each([
		{ name: "empty stop", reply: assistantMessage([]) },
		{ name: "thinking only", reply: assistantMessage([{ type: "thinking", thinking: THOUGHT }]) },
		{ name: "output limit", reply: assistantMessage([{ type: "text", text: "cut off" }], "length") },
		{
			name: "paused progress",
			reply: {
				...assistantMessage([{ type: "text", text: "checking" }]),
				stopDetails: { type: "pause_turn" as const },
			},
		},
	])("restores the draft live and on replay after $name without a complete rewrite", async ({ reply }) => {
		const { controller, ctx, helpers, stopStreaming } = createFixture(true);
		const draft = assistantMessage([{ type: "text", text: ANSWER }]);
		await streamFinalAnswer(controller, draft);
		await controller.handleEvent(review("revised"));
		vi.spyOn(ctx.session, "isAdvisorAnswerHoldActive").mockReturnValue(false);
		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
		await controller.handleEvent({ type: "message_end", message: reply });
		stopStreaming();
		await controller.handleEvent(AGENT_END);
		expect(rendered(ctx)).toContain(ANSWER);

		rebuild(helpers, ctx, [draft, advisorCard(true), reply]);
		expect(rendered(ctx)).toContain(ANSWER);
		expect(rendered(ctx)).not.toContain(REVISED_HELD_ANSWER_LABEL);
	});

	it("shows a collapsed draft again when its rewrite run ends without an answer", async () => {
		const { controller, ctx, stopStreaming } = createFixture(true);
		await streamFinalAnswer(controller, assistantMessage([{ type: "text", text: ANSWER }]));
		await controller.handleEvent(review("revised"));
		expect(rendered(ctx)).not.toContain(ANSWER);

		stopStreaming();
		await controller.handleEvent(AGENT_END);

		expect(rendered(ctx)).toContain(ANSWER);
		expect(await settled(assistantViews(ctx).at(-1)!)).toBe(true);
	});

	it("keeps a collapsed draft collapsed once its rewrite answers", async () => {
		const { controller, ctx, stopStreaming } = createFixture(true);
		await streamFinalAnswer(controller, assistantMessage([{ type: "text", text: ANSWER }]));
		await controller.handleEvent(review("revised"));
		const rewrite = assistantMessage([{ type: "text", text: "REWRITTEN ANSWER" }]);
		await streamFinalAnswer(controller, rewrite, "REWRITTEN ANSWER");
		await controller.handleEvent(review("released"));

		stopStreaming();
		await controller.handleEvent(AGENT_END);

		const text = rendered(ctx);
		expect(text).toContain("REWRITTEN ANSWER");
		expect(text).not.toContain(ANSWER);
		expect(text).toContain(REVISED_HELD_ANSWER_LABEL);
	});

	// A slow rewrite request: the loop stops before the request lands, and the
	// session reports a pause, not the run's end. The draft stays collapsed.
	it("keeps a draft sent back collapsed when the loop pauses before its rewrite starts", async () => {
		const { controller, ctx, stopStreaming } = createFixture(true);
		await streamFinalAnswer(controller, assistantMessage([{ type: "text", text: ANSWER }]));
		await controller.handleEvent(review("revised"));

		await controller.handleEvent({ type: "agent_pause", messages: [], yielded: false, awaiting: false });
		expect(rendered(ctx)).not.toContain(ANSWER);

		await controller.handleEvent({ type: "agent_start" });
		const card = advisorCard(true);
		await controller.handleEvent({ type: "message_start", message: card });
		await controller.handleEvent({ type: "message_end", message: card });
		const rewrite = assistantMessage([{ type: "text", text: "REWRITTEN ANSWER" }]);
		await streamFinalAnswer(controller, rewrite, "REWRITTEN ANSWER");
		await controller.handleEvent(review("released"));
		stopStreaming();
		await controller.handleEvent(AGENT_END);

		const text = rendered(ctx);
		expect(text).toContain("REWRITTEN ANSWER");
		expect(text).not.toContain(ANSWER);
		expect(text).toContain(REVISED_HELD_ANSWER_LABEL);
	});

	it("leaves an answer followed by an ordinary advisor card untouched on rebuild", () => {
		const { ctx, helpers } = createFixture(false);

		rebuild(helpers, ctx, [assistantMessage([{ type: "text", text: ANSWER }]), advisorCard(false)]);

		expect(rendered(ctx)).toContain(ANSWER);
		expect(rendered(ctx)).not.toContain(REVISED_HELD_ANSWER_LABEL);
	});

	it("keeps a draft the session still holds hidden across a rebuild and routes the review to it", async () => {
		const final = assistantMessage([{ type: "text", text: ANSWER }]);
		let hold: AnswerHold;
		const { controller, ctx, helpers } = createFixture(true, message => (message === final ? hold : undefined));
		await streamFinalAnswer(controller, final);
		hold = "held";

		rebuild(helpers, ctx, [final]);

		const [rebuilt] = assistantViews(ctx);
		expect(rendered(ctx)).not.toContain(ANSWER);
		expect(await settled(rebuilt!)).toBe(false);

		hold = "revised";
		await controller.handleEvent(review("revised"));

		expect(viewLines(rebuilt!)).toEqual([REVISED_HELD_ANSWER_LABEL]);
		expect(await settled(rebuilt!)).toBe(true);
	});

	it("renders a draft the session reports as revised in its one-line form before the card is persisted", () => {
		const final = assistantMessage([{ type: "text", text: ANSWER }]);
		const { ctx, helpers } = createFixture(false, message => (message === final ? "revised" : undefined));

		rebuild(helpers, ctx, [final]);

		expect(rendered(ctx)).toContain(REVISED_HELD_ANSWER_LABEL);
		expect(rendered(ctx)).not.toContain(ANSWER);
	});

	it("does not reveal a held draft when transcript anchors reset before a rebuild, and speaks it once on release", async () => {
		const spoken = recordSpeech("assistant");
		const final = assistantMessage([{ type: "text", text: ANSWER }]);
		let hold: AnswerHold;
		const { controller, ctx, helpers } = createFixture(true, message => (message === final ? hold : undefined));
		await streamFinalAnswer(controller, final);
		hold = "held";
		const [outgoing] = assistantViews(ctx);

		controller.resetTranscriptAnchors();
		expect(outgoing!.answerReview.peek()).toBe("held");
		rebuild(helpers, ctx, [final]);
		expect(rendered(ctx)).not.toContain(ANSWER);

		hold = undefined;
		await controller.handleEvent(review("released"));
		await controller.handleEvent(AGENT_END);
		expect(rendered(ctx)).toContain(ANSWER);
		expect(await settled(assistantViews(ctx)[0]!)).toBe(true);
		expect(spoken()).toEqual([ANSWER]);
	});
});
