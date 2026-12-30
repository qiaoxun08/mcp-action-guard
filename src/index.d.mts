export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type ActionStatus = 'dry_run' | 'running' | 'succeeded' | 'failed' | 'rolled_back';

export type ActionGuardErrorCode =
  | 'IDEMPOTENCY_CONFLICT'
  | 'ACTION_IN_PROGRESS'
  | 'POLICY_DENIED'
  | 'UNSAFE_COMMAND'
  | 'PATH_ESCAPE'
  | 'ROLLBACK_UNAVAILABLE'
  | 'ALREADY_ROLLED_BACK'
  | 'VALIDATION_ERROR';

export class ActionGuardError extends Error {
  code: ActionGuardErrorCode;
  details: Record<string, unknown>;
  constructor(code: ActionGuardErrorCode, message: string, details?: Record<string, unknown>);
}

export interface ActionReceipt<TResult = unknown, TRollback = unknown> {
  receiptId: string;
  idempotencyKey: string | null;
  tool: string;
  status: ActionStatus;
  replayed?: boolean;
  risk: RiskLevel;
  actor: string;
  argsDigest: string;
  redactedArgs: unknown;
  plan?: unknown;
  result?: TResult;
  rollbackData?: TRollback;
  rollbackResult?: unknown;
  error?: { code: string; message: string };
  durationMs?: number;
  createdAt?: string;
  completedAt?: string;
  rolledBackAt?: string;
}

export interface ReceiptStore {
  getById(receiptId: string): ActionReceipt | null;
  getByIdempotencyKey(key: string): ActionReceipt | null;
  begin(record: ActionReceipt): ActionReceipt;
  complete(receiptId: string, patch: Partial<ActionReceipt>): ActionReceipt | null;
  list(filter?: { tool?: string | null; status?: ActionStatus | null; limit?: number }): ActionReceipt[];
  close(): void;
}

export interface GuardPolicy {
  blockedTools?: string[];
  maxRisk?: RiskLevel;
  requireDryRunForHighRisk?: boolean;
  approve?: (ctx: {
    tool: string;
    risk: RiskLevel;
    actor: string;
    tenant: string | null;
    session: string | null;
    args: unknown;
    idempotencyKey: string | null;
  }) => boolean | { allowed: boolean; reason?: string } | Promise<boolean | { allowed: boolean; reason?: string }>;
}

export interface ActionContext {
  receiptId: string;
  idempotencyKey: string | null;
  setRollbackData(data: unknown): void;
}

export interface ExecuteSpec<TArgs = Record<string, unknown>> {
  tool: string;
  args?: TArgs;
  idempotencyKey?: string | null;
  dryRun?: boolean;
  dryRunConfirmed?: boolean;
  risk?: RiskLevel;
  actor?: string;
  tenant?: string | null;
  session?: string | null;
  ttlMs?: number;
  describeDryRun?: ((args: TArgs) => unknown | Promise<unknown>) | null;
  rollback?: ((rollbackData: unknown, receipt: ActionReceipt) => unknown | Promise<unknown>) | null;
}

export interface ActionGuard {
  execute<TArgs = Record<string, unknown>, TResult = unknown>(
    spec: ExecuteSpec<TArgs>,
    handler: (args: TArgs, ctx: ActionContext) => TResult | Promise<TResult>,
  ): Promise<ActionReceipt<TResult>>;
  rollback(receiptId: string): Promise<ActionReceipt>;
  registerRollback(tool: string, handler: (rollbackData: unknown, receipt: ActionReceipt) => unknown | Promise<unknown>): void;
  getReceipt(receiptId: string): ActionReceipt | null;
  listReceipts(filter?: { tool?: string | null; status?: ActionStatus | null; limit?: number }): ActionReceipt[];
  store: ReceiptStore;
}

export function createActionGuard(options?: {
  store?: ReceiptStore;
  policy?: GuardPolicy;
  rollbackHandlers?: Record<string, (rollbackData: unknown, receipt: ActionReceipt) => unknown | Promise<unknown>>;
  dedupeByArgs?: boolean;
  extraSecretKeys?: string[];
  previewTtlMs?: number;
}): ActionGuard;

export function createMemoryStore(): ReceiptStore;
export function createJsonlStore(filePath: string): ReceiptStore;
export function createSqliteStore(dbPath: string): ReceiptStore;

export function canonicalJson(value: unknown): string;
export function sha256Json(value: unknown): string;
export function redactSecrets<T>(value: T, extraKeys?: string[]): T;

export function assertWithinRoot(targetPath: string, rootDir: string): { fullPath: string; relativePath: string };
export function assertSafeArgv(
  binary: string,
  args?: string[],
  options?: { allowlist?: string[]; workspaceRoot?: string | null; pathArgIndices?: number[] },
): { binary: string; args: string[] };

export interface TrashEntry {
  entryId: string;
  receiptId: string | null;
  originalPath: string;
  bytes: number;
  sha256: string;
  reason: string;
  deletedAt: string;
  restoredAt: string | null;
}

export interface TrashLedger {
  softDelete(relPath: string, options?: { receiptId?: string | null; reason?: string }): TrashEntry;
  restore(entryId: string, options?: { force?: boolean }): TrashEntry & { restoredPath: string };
  list(): TrashEntry[];
  prune(options?: { olderThanMs?: number; nowMs?: number }): { removed: number; remaining: number };
}

export function createTrashLedger(options: { rootDir: string; trashDir?: string }): TrashLedger;

export interface GuardedToolDef<TArgs = Record<string, unknown>, TResult = unknown> {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  risk?: RiskLevel;
  describeDryRun?: (args: TArgs) => unknown | Promise<unknown>;
  handler: (args: TArgs, ctx: ActionContext) => TResult | Promise<TResult>;
  rollback?: (rollbackData: unknown, receipt: ActionReceipt) => unknown | Promise<unknown>;
}

export function wrapToolRegistry(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tools: GuardedToolDef<any, any>[] | Record<string, GuardedToolDef<any, any>>,
  guard: ActionGuard,
): {
  listTools(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  callTool(
    name: string,
    rawArgs?: Record<string, unknown>,
    options?: { idempotencyKey?: string | null; dryRun?: boolean; dryRunConfirmed?: boolean; actor?: string },
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; structuredContent?: unknown; isError: boolean }>;
};

export function wrapMcpJsonRpcHandler(
  baseHandler: (request: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>,
  guard: ActionGuard,
  toolConfigs?: Record<string, {
    risk?: RiskLevel;
    describeDryRun?: (args: Record<string, unknown>) => unknown | Promise<unknown>;
    rollback?: (rollbackData: unknown, receipt: ActionReceipt) => unknown | Promise<unknown>;
    extractRollbackData?: (response: Record<string, unknown>, args: Record<string, unknown>) => unknown;
  }>,
): (request: Record<string, unknown>) => Promise<Record<string, unknown>>;
