import type { MCPReinitializeFailureReason } from 'librechat-data-provider';
import type { ParsedServerConfig, LCAvailableTools, MCPTool } from '~/mcp/types';
import type { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { formatMCPServerTools, listGatewayTools } from './tools';
import { enterpriseAccess } from '~/enterprise/access';

/** Result that ends a reinitialization before it connects. */
export interface MCPReinitializeStopResult {
  availableTools: null;
  success: false;
  message: string;
  failureReason: MCPReinitializeFailureReason;
  oauthRequired: false;
  serverName: string;
  oauthUrl: null;
  tools: null;
}

/** The config a reinitialization connects with, or the result that ends it first. */
export type MCPReinitializeConfigResolution =
  | { serverConfig: ParsedServerConfig | undefined; result?: undefined }
  | {
      serverConfig?: undefined;
      result:
        | MCPReinitializeStopResult
        | {
            success: true;
            oauthRequired: false;
            serverName: string;
            message: string;
            tools: MCPTool[];
            availableTools: LCAvailableTools;
          };
    };

/**
 * Resolves the server config a reinitialization connects with. A config that failed inspection
 * is recovered through the registry, so a caller holding the stub connects with what inspection
 * stored, including a recovery another request made. While the server stays unreachable, the
 * reinitialization stops with an `unreachable` result.
 */
export async function resolveMCPReinitializeConfig(
  registry: Pick<MCPServersRegistry, 'recoverServerConfig'>,
  serverName: string,
  serverConfig: ParsedServerConfig | undefined,
  userId?: string,
  signal?: AbortSignal,
): Promise<MCPReinitializeConfigResolution> {
  if (enterpriseAccess.gateway.protects(serverName, serverConfig?.url)) {
    const tools = await listGatewayTools(serverName, serverConfig, userId, signal);
    return {
      result: {
        success: true,
        oauthRequired: false,
        serverName,
        message: 'MCP tools discovered',
        tools,
        availableTools: formatMCPServerTools(serverName, tools),
      },
    };
  }
  if (!serverConfig?.inspectionFailed) {
    return { serverConfig };
  }
  const recovered = await registry.recoverServerConfig(serverName, serverConfig, userId);
  if (recovered) {
    return { serverConfig: recovered };
  }
  return {
    result: {
      availableTools: null,
      success: false,
      message: `MCP server '${serverName}' is still unreachable`,
      failureReason: 'unreachable',
      oauthRequired: false,
      serverName,
      oauthUrl: null,
      tools: null,
    },
  };
}
