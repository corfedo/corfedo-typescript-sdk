import type { CodeSymbolLookupPage, LookupCodeSymbols } from "../generated/models.js";
import { type CallOptions, OperationGroup } from "./group.js";

export class SymbolsOperations extends OperationGroup {
  lookup(request: LookupCodeSymbols, options?: CallOptions): Promise<CodeSymbolLookupPage> {
    return this.transport.post(
      "api/v1/symbols/lookup",
      "lookupSymbols",
      "LookupCodeSymbols",
      request,
      "CodeSymbolLookupPage",
      options,
    );
  }
}
