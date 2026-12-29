import { ActionGuardError } from './errors.mjs';

function injectGuardSchema(inputSchema = { type: 'object', properties: {} }) {
  return {
    ...inputSchema,
    type: inputSchema.type ?? 'object',
    properties: {
      ...(inputSchema.properties ?? {}),
      _idempotency_key: {
        type: 'string',
        description: 'Optional idempotency key to prevent duplicate execution on retries.',
      },
      _dry_run: {
        type: 'boolean',
        description: 'Preview what the tool would do without applying side effects.',
      },
      _dry_run_confirmed: {
        type: 'boolean',
        description: 'Explicit confirmation for high-risk tools when requireDryRunForHighRisk is enabled.',
      },
    },
  };
}

function splitControlArgs(rawArgs = {}) {
  const {
    _idempotency_key: idempotencyKey,
    _dry_run: dryRun,
    _dry_run_confirmed: dryRunConfirmed,
    ...toolArgs
  } = rawArgs ?? {};
  return {
    idempotencyKey: typeof idempotencyKey === 'string' && idempotencyKey.trim() ? idempotencyKey.trim() : null,
    dryRun: Boolean(dryRun),
    dryRunConfirmed: Boolean(dryRunConfirmed),
    toolArgs,
  };
}

/**
 * Wraps a map or array of MCP tools with idempotency, dry-run, redaction, and rollback tracking.
 */
export function wrapToolRegistry(tools, guard) {
  const toolList = Array.isArray(tools) ? tools : Object.values(tools);
  const byName = new Map();
  for (const tool of toolList) {
    byName.set(tool.name, tool);
    if (typeof tool.rollback === 'function') {
      guard.registerRollback(tool.name, tool.rollback);
    }
  }

  return {
    listTools() {
      return toolList.map((tool) => ({
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: injectGuardSchema(tool.inputSchema),
      }));
    },

    async callTool(name, rawArgs = {}, options = {}) {
      const tool = byName.get(name);
      if (!tool) {
        return {
          content: [{ type: 'text', text: `Unknown tool: ${name}` }],
          isError: true,
        };
      }
      const { idempotencyKey, dryRun, dryRunConfirmed, toolArgs } = splitControlArgs(rawArgs);
      try {
        const receipt = await guard.execute(
          {
            tool: tool.name,
            args: toolArgs,
            idempotencyKey: options.idempotencyKey ?? idempotencyKey,
            dryRun: options.dryRun ?? dryRun,
            dryRunConfirmed: Boolean(options.dryRunConfirmed ?? dryRunConfirmed),
            risk: tool.risk ?? 'low',
            actor: options.actor ?? 'mcp-client',
            describeDryRun: tool.describeDryRun,
            rollback: tool.rollback,
          },
          tool.handler,
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(receipt, null, 2) }],
          structuredContent: receipt,
          isError: false,
        };
      } catch (error) {
        const payload = {
          code: error instanceof ActionGuardError ? error.code : 'EXECUTION_ERROR',
          message: error instanceof Error ? error.message : String(error),
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
          isError: true,
        };
      }
    },
  };
}

/**
 * Intercepts JSON-RPC `tools/call` requests before they hit an underlying MCP handler.
 */
export function wrapMcpJsonRpcHandler(baseHandler, guard, toolConfigs = {}) {
  return async (request) => {
    if (request?.method !== 'tools/call') {
      return baseHandler(request);
    }
    const name = request.params?.name;
    const config = toolConfigs[name] ?? {};
    const { idempotencyKey, dryRun, dryRunConfirmed, toolArgs } = splitControlArgs(request.params?.arguments ?? {});
    try {
      const receipt = await guard.execute(
        {
          tool: name,
          args: toolArgs,
          idempotencyKey,
          dryRun,
          dryRunConfirmed,
          risk: config.risk ?? 'low',
          describeDryRun: config.describeDryRun,
          rollback: config.rollback,
        },
        async (cleanArgs, ctx) => {
          const response = await baseHandler({
            ...request,
            params: { ...request.params, arguments: cleanArgs },
          });
          if (typeof config.extractRollbackData === 'function') {
            ctx.setRollbackData(config.extractRollbackData(response, cleanArgs));
          }
          return response?.result ?? response;
        },
      );
      return {
        jsonrpc: '2.0',
        id: request.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(receipt, null, 2) }],
          structuredContent: receipt,
          isError: false,
        },
      };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id: request.id,
        result: {
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        },
      };
    }
  };
}
