import { Schema } from "effect";

/**
 * The health route's answer. `version` is the release this server is (release design §2),
 * `null` when it runs from source: `bit status` and `bit start` read it.
 */
export const Health = Schema.Struct({
  status: Schema.Literal("ok"),
  version: Schema.NullOr(Schema.String),
});
export type Health = typeof Health.Type;

export * from "./http";
export * from "./api";
export * from "./modelOption";
export * from "./modelFamily";
export * from "./conversationModel";
export * from "./conversationTurn";
export * from "./conversation";
export * from "./conversationContext";
export * from "./triage";
export * from "./observation";
export * from "./briefing";
export * from "./asset";
export * from "./executionContext";
export * from "./contextAddress";
export * from "./servicePermission";
export * from "./executionContextViews";
export * from "./surface";
export * from "./surfaceGraph";
export * from "./scope";
export * from "./scopeImport";
export * from "./agentSessions";
export * from "./agents";
export * from "./prompts";
export * from "./agentFiles";
export * from "./briefFiles";
export * from "./skillFiles";
export * from "./facts";
export * from "./httpCapture";
export * from "./findings";
export * from "./reports";
export * from "./constraints";
export * from "./intent";
export * from "./attemptEnd";
export * from "./intentKind";
export * from "./inconclusiveReason";
export * from "./goal";
export * from "./goalSettings";
export * from "./goalReads";
export * from "./plan";
export * from "./fallbackWorker";
export * from "./plannerChannels";
export * from "./goalAgent";
export * from "./needsYou";
export * from "./yolo";
export * from "./messageUpload";
export * from "./event";
export * from "./eventLog";
export * from "./targetObservations";
export * from "./live";
export * from "./question";
export * from "./subagent";
export * from "./narrationCaps";
export * from "./mcpToolName";
export * from "./unknownField";
export * from "./none";
