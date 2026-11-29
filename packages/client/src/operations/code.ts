import type {
  CodeChunkResult,
  CodeFileResult,
  CodeSymbolPage,
  CodeTreePage,
  ListCodeSymbols,
  ListCodeTree,
  ReadCodeChunks,
  ReadCodeFile,
} from "../generated/models.js";
import { type CallOptions, echoes, OperationGroup } from "./group.js";

export class CodeOperations extends OperationGroup {
  readFile(request: ReadCodeFile, options?: CallOptions): Promise<CodeFileResult> {
    return this.transport.post(
      "api/v1/code/file",
      "readFile",
      "ReadCodeFile",
      request,
      "CodeFileResult",
      options,
      echoes(request.path, "readFile"),
    );
  }

  listTree(request: ListCodeTree, options?: CallOptions): Promise<CodeTreePage> {
    return this.transport.post("api/v1/code/tree", "listTree", "ListCodeTree", request, "CodeTreePage", options);
  }

  listSymbols(request: ListCodeSymbols, options?: CallOptions): Promise<CodeSymbolPage> {
    return this.transport.post(
      "api/v1/code/symbols",
      "listFileSymbols",
      "ListCodeSymbols",
      request,
      "CodeSymbolPage",
      options,
      echoes(request.path, "listFileSymbols"),
    );
  }

  readChunks(request: ReadCodeChunks, options?: CallOptions): Promise<CodeChunkResult> {
    return this.transport.post(
      "api/v1/code/chunks",
      "readChunks",
      "ReadCodeChunks",
      request,
      "CodeChunkResult",
      options,
      echoes(request.path, "readChunks"),
    );
  }
}
