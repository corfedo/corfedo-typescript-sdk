import type { CodeCompletions, CompleteCode } from "../generated/models.js";
import { type CallOptions, OperationGroup } from "./group.js";

export class CompletionsOperations extends OperationGroup {
  get(request: CompleteCode, options?: CallOptions): Promise<CodeCompletions> {
    return this.transport.post(
      "api/v1/completions",
      "completeCode",
      "CompleteCode",
      request,
      "CodeCompletions",
      options,
    );
  }
}
