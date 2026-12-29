#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  assertWithinRoot,
  createActionGuard,
  createJsonlStore,
  createSqliteStore,
  createTrashLedger,
  wrapToolRegistry,
} from '../src/index.mjs';
import { isSqliteAvailable } from '../src/stores.mjs';

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

const flags = parseFlags(process.argv.slice(2));
const rootDir = resolve(typeof flags.root === 'string' ? flags.root : './workspace');
mkdirSync(rootDir, { recursive: true });
const explicitStore = typeof flags.store === 'string' ? resolve(flags.store) : null;
const store = explicitStore
  ? (explicitStore.endsWith('.jsonl') || explicitStore.endsWith('.ndjson')
      ? createJsonlStore(explicitStore)
      : createSqliteStore(explicitStore))
  : (isSqliteAvailable()
      ? createSqliteStore(join(rootDir, '.action-guard.db'))
      : createJsonlStore(join(rootDir, '.action-guard.jsonl')));

const trash = createTrashLedger({ rootDir });
const guard = createActionGuard({
  store,
  policy: {
    maxRisk: 'high',
    requireDryRunForHighRisk: true,
  },
});

const registry = wrapToolRegistry(
  [
    {
      name: 'note.write',
      description: 'Create or overwrite a note inside the confined workspace root.',
      risk: 'low',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside workspace root.' },
          content: { type: 'string', description: 'Text content to write.' },
        },
        required: ['path', 'content'],
      },
      handler: (args, ctx) => {
        const checked = assertWithinRoot(args.path, rootDir);
        const existed = existsSync(checked.fullPath);
        const previous = existed ? readFileSync(checked.fullPath, 'utf8') : null;
        mkdirSync(dirname(checked.fullPath), { recursive: true });
        writeFileSync(checked.fullPath, String(args.content), 'utf8');
        ctx.setRollbackData({ kind: 'write', path: checked.relativePath, existed, previous });
        return { written: checked.relativePath, bytes: Buffer.byteLength(String(args.content), 'utf8') };
      },
      rollback: (data) => {
        const checked = assertWithinRoot(data.path, rootDir);
        if (data.existed) {
          writeFileSync(checked.fullPath, data.previous, 'utf8');
          return { restoredPrevious: data.path };
        }
        const entry = trash.softDelete(data.path, { reason: 'rollback note.write' });
        return { movedToTrash: entry.entryId };
      },
    },
    {
      name: 'note.delete',
      description: 'Move a workspace file into the SHA-256 verified trash ledger. Requires matching _dry_run preview first.',
      risk: 'high',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside workspace root.' },
        },
        required: ['path'],
      },
      describeDryRun: (args) => {
        const checked = assertWithinRoot(args.path, rootDir);
        return { action: 'soft-delete', target: checked.relativePath, exists: existsSync(checked.fullPath) };
      },
      handler: (args, ctx) => {
        const entry = trash.softDelete(args.path, { receiptId: ctx.receiptId, reason: 'mcp note.delete' });
        ctx.setRollbackData({ entryId: entry.entryId });
        return { movedToTrash: true, entryId: entry.entryId, sha256: entry.sha256 };
      },
      rollback: (data) => trash.restore(data.entryId),
    },
  ],
  guard,
);

const ACTION_ROLLBACK_TOOL = {
  name: 'action.rollback',
  description: 'Roll back a previously succeeded receipt by ID.',
  inputSchema: {
    type: 'object',
    properties: {
      receiptId: { type: 'string', description: 'Receipt ID returned by note.write or note.delete.' },
    },
    required: ['receiptId'],
  },
};

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'notifications/initialized') return;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'mcp-action-guard-example', version: '0.1.0' },
        capabilities: { tools: {} },
      },
    });
    return;
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: { tools: [...registry.listTools(), ACTION_ROLLBACK_TOOL] },
    });
    return;
  }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (name === 'action.rollback') {
      try {
        const undone = await guard.rollback(args.receiptId);
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(undone, null, 2) }],
            structuredContent: undone,
            isError: false,
          },
        });
      } catch (err) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
            isError: true,
          },
        });
      }
      return;
    }
    const result = await registry.callTool(name, args);
    send({ jsonrpc: '2.0', id, result });
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  chain = chain.then(() => handle(parsed));
});
process.on('SIGINT', () => {
  guard.store.close();
  process.exit(0);
});
