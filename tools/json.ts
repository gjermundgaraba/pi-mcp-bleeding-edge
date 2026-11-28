import type { JsonValue } from "@earendil-works/pi-ai";
import type { ContentBlock as PiContentBlock } from "@earendil-works/pi-mcp";
import type { ContentBlock } from "@modelcontextprotocol/client";

/**
 * A value from an MCP message as JSON for codemode scripts. The SDK parsed it from JSON-RPC, so it
 * is JSON already; only its static type does not say so.
 */
export const asJsonValue = (value: unknown): JsonValue => value as JsonValue;

/**
 * Content blocks as pi-mcp types them. The SDK's types let optional fields hold `undefined`, which
 * values parsed from JSON never do; pi-mcp's types don't.
 */
export const asPiContent = (
  blocks: readonly ContentBlock[]
): PiContentBlock[] => blocks as PiContentBlock[];
