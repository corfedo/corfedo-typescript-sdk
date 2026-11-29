import type { LookupScopeNames, ScopeNameSuggestions } from "../generated/models.js";
import { type CallOptions, OperationGroup } from "./group.js";

export class ScopeOperations extends OperationGroup {
  /** Repository and context names starting with a prefix, for building search scopes. */
  lookup(request: LookupScopeNames, options?: CallOptions): Promise<ScopeNameSuggestions> {
    return this.transport.post(
      "api/v1/scope/lookup",
      "lookupScope",
      "LookupScopeNames",
      request,
      "ScopeNameSuggestions",
      options,
    );
  }
}
