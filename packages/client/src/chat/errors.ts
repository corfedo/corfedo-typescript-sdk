import type { AiRunOutcome } from "../generated/models.js";

/** Code `unsupported_input`: the call carries input a Corfedo chat model cannot send. Nothing was sent. */
export class CorfedoUnsupportedInputError extends Error {
  readonly code = "unsupported_input";
  /** The input that is not supported, such as `temperature` or `system message`. */
  readonly input: string;

  constructor(input: string, reason: string) {
    super(`unsupported_input: ${input}: ${reason}`);
    this.name = "CorfedoUnsupportedInputError";
    this.input = input;
  }
}

/**
 * Text the streaming call already returned was discarded by the run, for example after a crash before its step
 * committed. The run continues; its answer can be read with the run ID.
 */
export class CorfedoOutputDiscardedError extends Error {
  readonly runId: string;
  readonly conversationId: string;

  constructor(runId: string, conversationId: string) {
    super(`Text already returned for run ${runId} was discarded. The run continues and its answer can be read.`);
    this.name = "CorfedoOutputDiscardedError";
    this.runId = runId;
    this.conversationId = conversationId;
  }
}

/** The run ended without an answer: its outcome is a failure, a limit, an invalid structured answer or a cancellation. */
export class CorfedoRunError extends Error {
  readonly runId: string;
  readonly conversationId: string;
  readonly outcome: AiRunOutcome | (string & {});
  readonly failureCategory: string | null;

  constructor(
    runId: string,
    conversationId: string,
    outcome: AiRunOutcome | (string & {}),
    failureCategory: string | null,
  ) {
    super(
      `Run ${runId} ended ${outcome} without an answer${failureCategory === null ? "." : ` (${failureCategory}).`}`,
    );
    this.name = "CorfedoRunError";
    this.runId = runId;
    this.conversationId = conversationId;
    this.outcome = outcome;
    this.failureCategory = failureCategory;
  }
}
