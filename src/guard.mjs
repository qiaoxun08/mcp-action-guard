import { randomUUID } from 'node:crypto';
import { ActionGuardError } from './errors.mjs';
import { redactSecrets, sha256Json } from './redact.mjs';
import { createMemoryStore } from './stores.mjs';

const RISK_RANK = { low: 1, medium: 2, high: 3, critical: 4 };
const DEFAULT_PREVIEW_TTL_MS = 15 * 60 * 1000;
const MAX_PREVIEW_ENTRIES = 10_000;

export function createActionGuard({
  store = createMemoryStore(),
  policy = {},
  rollbackHandlers = {},
  dedupeByArgs = false,
  extraSecretKeys = [],
  previewTtlMs = DEFAULT_PREVIEW_TTL_MS,
} = {}) {
  const registeredRollbacks = new Map(Object.entries(rollbackHandlers));
  const blockedTools = new Set(policy.blockedTools ?? []);
  if (policy.maxRisk !== undefined && !Object.hasOwn(RISK_RANK, policy.maxRisk)) {
    throw new ActionGuardError('VALIDATION_ERROR', `Unknown maxRisk "${policy.maxRisk}".`);
  }
  const maxRiskRank = policy.maxRisk ? RISK_RANK[policy.maxRisk] : RISK_RANK.critical;
  const previewedActions = new Map();
  const inFlightKeys = new Set();

  async function execute(spec, handler) {
    const {
      tool,
      args = {},
      idempotencyKey = null,
      dryRun = false,
      risk = 'low',
      actor = 'agent',
      tenant = null,
      session = null,
      ttlMs = 24 * 60 * 60 * 1000,
      describeDryRun = null,
      rollback = null,
    } = spec;

    if (!tool || typeof tool !== 'string') {
      throw new ActionGuardError('VALIDATION_ERROR', 'Tool name must be a non-empty string.');
    }
    if (typeof handler !== 'function') {
      throw new ActionGuardError('VALIDATION_ERROR', `Handler must be a function for tool "${tool}".`);
    }

    const argsDigest = sha256Json(args);
    const previewKey = [tool, actor, tenant ?? '', session ?? '', argsDigest].join(':');
    const redactedArgs = redactSecrets(args, extraSecretKeys);
    if (!Object.hasOwn(RISK_RANK, risk)) {
      throw new ActionGuardError('VALIDATION_ERROR', `Unknown risk "${risk}"; refusing to treat it as low risk.`);
    }
    const riskRank = RISK_RANK[risk];

    const now = Date.now();
    for (const [key, timestamp] of previewedActions) {
      if (now - timestamp > previewTtlMs) previewedActions.delete(key);
    }
    if (previewedActions.size >= MAX_PREVIEW_ENTRIES) {
      const oldestKey = previewedActions.keys().next().value;
      if (oldestKey !== undefined) previewedActions.delete(oldestKey);
    }

    if (blockedTools.has(tool)) {
      throw new ActionGuardError('POLICY_DENIED', `Tool "${tool}" is blocked by policy.`, { tool });
    }
    if (riskRank > maxRiskRank) {
      throw new ActionGuardError(
        'POLICY_DENIED',
        `Tool "${tool}" risk "${risk}" exceeds maxRisk "${policy.maxRisk}".`,
        { tool, risk, maxRisk: policy.maxRisk },
      );
    }

    if (dryRun) {
      const plan = describeDryRun
        ? redactSecrets(await describeDryRun(args), extraSecretKeys)
        : { summary: `Would execute "${tool}"`, tool, args: redactedArgs };
      previewedActions.set(previewKey, Date.now());
      return {
        receiptId: `dry_${randomUUID().slice(0, 12)}`,
        idempotencyKey: idempotencyKey ?? null,
        tool,
        status: 'dry_run',
        replayed: false,
        risk,
        actor,
        argsDigest,
        redactedArgs,
        plan,
      };
    }

    const effectiveKey = idempotencyKey ?? (dedupeByArgs ? `${tool}:${argsDigest}` : null);
    if (effectiveKey && inFlightKeys.has(effectiveKey)) {
      throw new ActionGuardError(
        'ACTION_IN_PROGRESS',
        `Action for idempotency key "${effectiveKey}" is already running.`,
        { idempotencyKey: effectiveKey },
      );
    }

    if (effectiveKey) inFlightKeys.add(effectiveKey);
    try {
      // Idempotent replay of an already-succeeded call must return its receipt without requiring a fresh preview.
      if (effectiveKey) {
        const existing = store.getByIdempotencyKey(effectiveKey);
        if (existing) {
          if (existing.status === 'running') {
            throw new ActionGuardError(
              'ACTION_IN_PROGRESS',
              `Action for idempotency key "${effectiveKey}" is already running.`,
              { idempotencyKey: effectiveKey, receiptId: existing.receiptId },
            );
          }
          const ageMs = existing.completedAt ? Date.now() - Date.parse(existing.completedAt) : 0;
          if (existing.status === 'succeeded' && ageMs <= ttlMs) {
            if (existing.argsDigest !== argsDigest) {
              throw new ActionGuardError(
                'IDEMPOTENCY_CONFLICT',
                `Idempotency key "${effectiveKey}" was already used with different arguments.`,
                { idempotencyKey: effectiveKey, receiptId: existing.receiptId },
              );
            }
            return { ...existing, replayed: true };
          }
        }
      }

      if (policy.requireDryRunForHighRisk && riskRank >= RISK_RANK.high) {
        const previewedAt = previewedActions.get(previewKey);
        const validPreview = previewedAt !== undefined && Date.now() - previewedAt <= previewTtlMs;
        if (!spec.dryRunConfirmed && !validPreview) {
          throw new ActionGuardError(
            'POLICY_DENIED',
            `High-risk tool "${tool}" requires a matching dryRun=true preview with the same arguments (or dryRunConfirmed=true).`,
            { tool, risk },
          );
        }
        if (validPreview) previewedActions.delete(previewKey);
      }

      if (typeof policy.approve === 'function') {
        const decision = await policy.approve({ tool, risk, actor, tenant, session, args: redactedArgs, idempotencyKey });
        if (decision === false || (decision && decision.allowed === false)) {
          const reason = typeof decision === 'object' && decision.reason ? decision.reason : 'approval rejected';
          throw new ActionGuardError('POLICY_DENIED', `Policy denied "${tool}": ${reason}`, { tool, reason });
        }
      }

      if (rollback) {
        registeredRollbacks.set(tool, rollback);
      }

      const receiptId = `rcpt_${randomUUID().slice(0, 12)}`;
      const startedAt = Date.now();
      store.begin({
        receiptId,
        idempotencyKey: effectiveKey,
        tool,
        status: 'running',
        risk,
        actor,
        argsDigest,
        redactedArgs,
        createdAt: new Date(startedAt).toISOString(),
      });

      try {
        let capturedRollbackData;
        const ctx = {
          receiptId,
          idempotencyKey: effectiveKey,
          setRollbackData(data) {
            capturedRollbackData = data;
          },
        };
        const result = await handler(args, ctx);
        const completed = store.complete(receiptId, {
          status: 'succeeded',
          result: redactSecrets(result, extraSecretKeys),
          rollbackData: redactSecrets(capturedRollbackData, extraSecretKeys),
          durationMs: Date.now() - startedAt,
          completedAt: new Date().toISOString(),
        });
        return { ...completed, replayed: false };
      } catch (error) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error), extraSecretKeys);
        const code = error instanceof ActionGuardError ? error.code : 'EXECUTION_ERROR';
        store.complete(receiptId, {
          status: 'failed',
          error: { code, message },
          durationMs: Date.now() - startedAt,
          completedAt: new Date().toISOString(),
        });
        throw error;
      }
    } finally {
      if (effectiveKey) inFlightKeys.delete(effectiveKey);
    }
  }

  async function rollback(receiptId) {
    const receipt = store.getById(receiptId);
    if (!receipt) {
      throw new ActionGuardError('ROLLBACK_UNAVAILABLE', `Receipt not found: ${receiptId}`);
    }
    if (receipt.status === 'rolled_back') {
      throw new ActionGuardError('ALREADY_ROLLED_BACK', `Receipt already rolled back: ${receiptId}`);
    }
    if (receipt.status !== 'succeeded') {
      throw new ActionGuardError(
        'ROLLBACK_UNAVAILABLE',
        `Receipt "${receiptId}" cannot be rolled back from status "${receipt.status}".`,
      );
    }
    const handler = registeredRollbacks.get(receipt.tool);
    if (typeof handler !== 'function') {
      throw new ActionGuardError(
        'ROLLBACK_UNAVAILABLE',
        `No rollback handler registered for tool "${receipt.tool}".`,
      );
    }
    const outcome = await handler(receipt.rollbackData, receipt);
    const updated = store.complete(receiptId, {
      status: 'rolled_back',
      rolledBackAt: new Date().toISOString(),
    });
    return { ...updated, rollbackResult: redactSecrets(outcome, extraSecretKeys) };
  }

  function registerRollback(tool, handler) {
    registeredRollbacks.set(tool, handler);
  }

  return {
    execute,
    rollback,
    registerRollback,
    getReceipt: (id) => store.getById(id),
    listReceipts: (filter) => store.list(filter),
    store,
  };
}
