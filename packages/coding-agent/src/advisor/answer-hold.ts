import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import heldAnswerGuidance from "../prompts/advisor/held-answer-guidance.md" with { type: "text" };
import type { AgentSessionEvent } from "../session/agent-session-events";
import { isTerminalTextAssistantAnswer } from "../session/queued-messages";
import { isHoldableAnswer } from "../session/transcript/held-answer";
import { cfgAdvisorHoldFinalAnswer, cfgAdvisorHoldFinalAnswerTimeout } from "./settings";

/** Conversation-local outcomes. Ratings are explicit, never inferred from text differences. */
export interface AnswerReviewStats {
	held: number;
	rewrites: number;
	completed: number;
	waitMs: number;
	rated: number;
	improved: number;
	canRate: boolean;
}

interface AdvisorAnswerHoldHost {
	readonly session: {
		readonly settings: Settings;
		emitAfterTurnEnd(turn: AgentMessage | undefined, event: AgentSessionEvent): void;
	};
	readonly tuiTranscript: boolean;
	hasWaitingReview(): boolean;
	steerPreservesAsCard(): boolean;
}

/** A final answer held from its `message_start`. */
export interface HeldTurn {
	/** The held message. */
	readonly turn: AssistantMessage;
	/** Time the draft finished, excluding generation of the original answer. */
	readonly readyAt: number;
	/** The boundary's abort signal; an aborted boundary writes no replacement. */
	readonly signal: AbortSignal | undefined;
	/** The merged flush sent the answer back for a rewrite. */
	revised: boolean;
	/** The `advisor.holdFinalAnswerTimeout` timer of a running review. */
	timer: NodeJS.Timeout | undefined;
}

/**
 * Session side of `advisor.holdFinalAnswer`. Decides at each primary assistant
 * `message_start` whether the interactive TUI keeps the answer from the user,
 * follows the held answer through its terminal-boundary review, and emits the
 * `advisor_answer_review` events (`reviewing`, then `released` or `revised`).
 * `SessionAdvisors` runs the review and calls in at the boundary.
 */
export class AdvisorAnswerHold {
	readonly #host: AdvisorAnswerHoldHost;
	/** Decision for the current primary assistant message, taken at its `message_start`. */
	#held = false;
	/** The boundary whose answer is still hidden. */
	#open: HeldTurn | undefined;
	#rewriteSince: number | undefined;
	#stats: AnswerReviewStats | undefined;
	/**
	 * The most recent held answer and its review state. Rebuilt transcripts
	 * read it ({@link stateOf}) so a draft still under review, or already
	 * replaced, never renders in full.
	 */
	#latest: { message: AssistantMessage; state: "held" | "revised" } | undefined;

	constructor(host: AdvisorAnswerHoldHost) {
		this.#host = host;
	}

	/**
	 * Decide once whether the primary assistant message now starting is held.
	 * Runs before listeners receive its `message_start`, so the UI and the
	 * turn's boundary read the same decision; setting or advisor changes apply
	 * from the next assistant message.
	 */
	onMessageStart(): void {
		this.#held =
			this.#host.tuiTranscript &&
			cfgAdvisorHoldFinalAnswer.get(this.#host.session.settings) &&
			!this.#host.steerPreservesAsCard() &&
			this.#host.hasWaitingReview();
	}

	/** Whether the current primary assistant message is held: decided when it started. */
	get active(): boolean {
		return this.#held;
	}

	/**
	 * Review state of `message` when it is the most recent held draft: `held`
	 * while its review runs, `revised` once the review sent it back for a
	 * rewrite. `undefined` once released or for any other message.
	 */
	stateOf(message: AgentMessage): "held" | "revised" | undefined {
		const latest = this.#latest;
		if (!latest || message.role !== "assistant") return undefined;
		// The loop hands the advisors its live turn message but emits and persists
		// a snapshot of it: both keep the stream's start timestamp and model.
		const held = latest.message;
		return held.timestamp === message.timestamp && held.model === message.model ? latest.state : undefined;
	}

	/** Settled holds only. An unfinished rewrite still contributes to the wait when the run ends. */
	get stats(): Readonly<AnswerReviewStats> | undefined {
		return this.#stats;
	}

	/** Accept one rating for the most recent completed rewrite, until the next hold. */
	rateRewrite(improved: boolean): boolean {
		if (!this.#stats?.canRate) return false;
		this.#stats.canRate = false;
		this.#stats.rated++;
		if (improved) this.#stats.improved++;
		return true;
	}

	/** A paused loop can still deliver a rewrite. Only the end of the run restores a missing one. */
	onRunEnd(): void {
		if (this.#rewriteSince === undefined) return;
		this.#recordOutcome(this.#rewriteSince, "restored");
		this.#latest = undefined;
	}

	/** Forget the held answer and its measurements at a conversation boundary. */
	reset(): void {
		clearTimeout(this.#open?.timer);
		this.#open = undefined;
		this.#latest = undefined;
		this.#held = false;
		this.#rewriteSince = undefined;
		this.#stats = undefined;
	}

	/**
	 * A primary boundary opens. Returns the turn when its message was held at
	 * `message_start` and ended as a final answer; any other turn keeps the
	 * normal path. Only a terminal boundary hides the answer for a review.
	 */
	openBoundary(
		turn: AgentMessage | undefined,
		terminal: boolean,
		signal: AbortSignal | undefined,
	): HeldTurn | undefined {
		if (!terminal) {
			// The loop will sample again. Do not hide progress during a tool-loop review.
			if (this.#held && isTerminalTextAssistantAnswer(turn)) this.#emit(turn, "released");
			return undefined;
		}
		if (!this.#held && this.#rewriteSince === undefined) return undefined;
		if (!isHoldableAnswer(turn)) return undefined;
		if (this.#rewriteSince !== undefined) this.#recordOutcome(this.#rewriteSince, "completed");
		if (!this.#held) return undefined;
		if (this.#stats) this.#stats.canRate = false;
		this.#latest = { message: turn, state: "held" };
		this.#open = { turn, readyAt: performance.now(), signal, revised: false, timer: undefined };
		return this.#open;
	}

	/**
	 * Waiting reviews of a held terminal answer started. Starts
	 * `advisor.holdFinalAnswerTimeout`: the answer is shown once its review has
	 * run that long. The boundary keeps waiting under its catch-up policy; its
	 * notes then arrive as an ordinary correction, because the user has read
	 * the answer. 0 disables the limit.
	 */
	startReview(held: HeldTurn | undefined): void {
		if (!held) return;
		const seconds = cfgAdvisorHoldFinalAnswerTimeout.get(this.#host.session.settings);
		if (seconds > 0) {
			held.timer = setTimeout(() => {
				if (this.#open === held) this.showDraft();
			}, seconds * 1000);
		}
		this.#emit(held.turn, "reviewing");
	}

	/** Show the answer now. The review continues, but its notes can only correct visible work. */
	showDraft(): boolean {
		const held = this.#open;
		if (!held || held.revised) return false;
		this.closeBoundary(held);
		return true;
	}

	/**
	 * Whether the boundary's merged flush may send the held answer back for a
	 * rewrite: the answer is still hidden, its boundary was not aborted (an
	 * aborted one writes no replacement), and a steer can start a turn.
	 */
	canSendBack(): boolean {
		const open = this.#open;
		return open !== undefined && open.signal?.aborted !== true && !this.#host.steerPreservesAsCard();
	}

	/** Marks the held answer as sent back; returns the rewrite request that carries `batch`. */
	sendBack(batch: string): string {
		if (this.#open) this.#open.revised = true;
		return prompt.render(heldAnswerGuidance, { batch });
	}

	/** The boundary closed, after its merged flush: show the held answer, or collapse one sent back. */
	closeBoundary(held: HeldTurn | undefined): void {
		if (!held || this.#open !== held) return;
		clearTimeout(held.timer);
		this.#open = undefined;
		if (held.revised) {
			this.#latest = { message: held.turn, state: "revised" };
			this.#rewriteSince = held.readyAt;
		} else {
			this.#latest = undefined;
			this.#recordOutcome(held.readyAt, "released");
		}
		this.#emit(held.turn, held.revised ? "revised" : "released");
	}

	#recordOutcome(readyAt: number, outcome: "released" | "completed" | "restored"): void {
		const stats = (this.#stats ??= {
			held: 0,
			rewrites: 0,
			completed: 0,
			waitMs: 0,
			rated: 0,
			improved: 0,
			canRate: false,
		});
		stats.held++;
		stats.waitMs += performance.now() - readyAt;
		if (outcome !== "released") stats.rewrites++;
		if (outcome === "completed") stats.completed++;
		stats.canRate = outcome === "completed";
		this.#rewriteSince = undefined;
	}

	#emit(turn: AssistantMessage, state: "reviewing" | "released" | "revised"): void {
		this.#host.session.emitAfterTurnEnd(turn, { type: "advisor_answer_review", state });
	}
}
