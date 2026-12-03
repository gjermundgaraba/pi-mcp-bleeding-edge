/**
 * The extension's MCP client without pi's session: one server's connection on pi-mcp's `McpClient`,
 * with protocol negotiation, reconnects, sign-in detection, and verified skill reads, and the conversion of its
 * results to model content. For hosts that manage their own servers and credentials, such as a
 * pi-durable app.
 */
export { ServerConnection } from "./connection/connection.ts";

export type {
  CallOptions,
  ConnectionAuth,
  ConnectionOptions,
  ConnectionState,
  ProtocolEra,
  ServerTarget,
  ToolArguments,
} from "./connection/connection.ts";

export { MODERN_PROTOCOL_VERSION } from "./connection/connection.ts";

export { SkillVerificationError } from "./connection/skills.ts";

export type {
  Skill,
  SkillFile,
  SkillResource,
  SkillVerificationReason,
} from "./connection/skills.ts";

export { SignInRequiredError } from "./oauth/errors.ts";

export { createOAuthConnectionAuth } from "./oauth/connection-auth.ts";

export type {
  ConnectionCredentials,
  OAuthConnectionAuth,
} from "./oauth/connection-auth.ts";

export { storedTokens } from "./oauth/store.ts";

export type { StoredServerAuth, StoredTokens } from "./oauth/store.ts";

export type { OAuthChallenge } from "./oauth/errors.ts";

export { toolResultContent } from "./tools/content.ts";

// Pi's naming of MCP tools and namespaces and its input-schema defaults, so a host names and shapes
// tools as pi does without depending on pi-mcp itself.
export {
  createMcpToolName,
  mcpNamespace,
  mcpServerSummary,
  normalizeMcpInputSchema,
} from "@earendil-works/pi-mcp";

export type {
  CallToolResult,
  ContentBlock,
  LimitedMcpContent,
  McpModelContentOptions,
  McpOutputSaver,
  Tool,
} from "@earendil-works/pi-mcp";
