import { limitMcpContent, toMcpModelContent } from "@earendil-works/pi-mcp";
import type {
  LimitedMcpContent,
  McpModelContentOptions,
} from "@earendil-works/pi-mcp";
import type { CallToolResult } from "@modelcontextprotocol/client";

import { asPiContent } from "./json.ts";

/** The tool that reads resources named by resource links. */
export const READ_MCP_RESOURCE_TOOL = "read_mcp_resource";

/**
 * Model-facing content of a tool result within pi's MCP output limit: longer text is cut in the
 * middle, and with `saveOutput` the full text is saved where the result names. A result without content shows its
 * structured content, and an error without text says which tool failed.
 */
export const toolResultContent = async (
  server: string,
  tool: string,
  result: CallToolResult,
  options: McpModelContentOptions = {}
): Promise<LimitedMcpContent> => {
  const converted = await toMcpModelContent(
    server,
    {
      content: asPiContent(result.content),
      structuredContent: result.structuredContent,
    },
    options
  );

  const text = converted
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");

  if (result.isError === true && text === "") {
    converted.push({
      type: "text",
      text: `MCP tool ${server}/${tool} returned an error`,
    });
  }

  return await limitMcpContent(converted, options.saveOutput);
};
