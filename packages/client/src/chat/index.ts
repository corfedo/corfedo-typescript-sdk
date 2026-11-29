// Framework-neutral parts of Corfedo's stateful chat models: what a call sends, the input rules, the streamed
// text tracking and the typed errors. Framework adapters map their prompts and output parts onto these.
export { CorfedoOutputDiscardedError, CorfedoRunError, CorfedoUnsupportedInputError } from "./errors.js";
export {
  answerText,
  type ChatHistoryMessage,
  type ChatRequest,
  type ChatTurn,
  type ChatUpdate,
  type CorfedoChatMetadata,
  type CorfedoChatOptions,
  callId,
  finishMetadata,
  followTurn,
  metadataConversation,
  openTurn,
  readChatOptions,
  readTurn,
  turnFinish,
  turnMetadata,
  turnUsage,
  unsupported,
} from "./turn.js";
