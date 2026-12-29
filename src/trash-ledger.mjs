import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ActionGuardError } from './errors.mjs';
import { assertWithinRoot } from './safe-cli.mjs';

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function moveFileSync(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  try {
    renameSync(src, dest);
  } catch (error) {
    if (error && error.code === 'EXDEV') {
      copyFileSync(src, dest);
      rmSync(src, { force: true });
    } else {
      throw error;
    }
  }
}

/**
 * Reversible soft-delete ledger. Files moved by an agent are stored by ID with
 * SHA-256 digests so rollback restores the exact original bytes to the original path.
 */
export function createTrashLedger({ rootDir, trashDir = join(rootDir, '.action-guard-trash') }) {
  const rootAbs = resolve(rootDir);
  const trashAbs = resolve(trashDir);
  const blobsDir = join(trashAbs, 'blobs');
  const manifestPath = join(trashAbs, 'manifest.json');

  function loadManifest() {
    if (!existsSync(manifestPath)) return { version: 1, entries: [] };
    return JSON.parse(readFileSync(manifestPath, 'utf8'));
  }

  function saveManifest(manifest) {
    mkdirSync(trashAbs, { recursive: true });
    const temp = `${manifestPath}.tmp`;
    writeFileSync(temp, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    renameSync(temp, manifestPath);
  }

  return {
    softDelete(relPath, { receiptId = null, reason = '' } = {}) {
      const checked = assertWithinRoot(relPath, rootAbs);
      if (!existsSync(checked.fullPath)) {
        throw new ActionGuardError('VALIDATION_ERROR', `File not found: ${checked.relativePath}`);
      }
      const stats = statSync(checked.fullPath);
      if (!stats.isFile()) {
        throw new ActionGuardError('VALIDATION_ERROR', `Only regular files can be soft-deleted: ${checked.relativePath}`);
      }
      const entryId = `trash_${randomUUID().slice(0, 12)}`;
      const sha256 = sha256File(checked.fullPath);
      const blobPath = join(blobsDir, entryId);
      moveFileSync(checked.fullPath, blobPath);

      const entry = {
        entryId,
        receiptId,
        originalPath: checked.relativePath,
        bytes: stats.size,
        sha256,
        reason,
        deletedAt: new Date().toISOString(),
        restoredAt: null,
      };
      const manifest = loadManifest();
      manifest.entries.push(entry);
      saveManifest(manifest);
      return entry;
    },

    restore(entryId, { force = false } = {}) {
      const manifest = loadManifest();
      const entry = manifest.entries.find((item) => item.entryId === entryId);
      if (!entry) {
        throw new ActionGuardError('ROLLBACK_UNAVAILABLE', `Trash entry not found: ${entryId}`);
      }
      if (entry.restoredAt) {
        throw new ActionGuardError('ALREADY_ROLLED_BACK', `Trash entry already restored: ${entryId}`);
      }
      const blobPath = join(blobsDir, entry.entryId);
      if (!existsSync(blobPath)) {
        throw new ActionGuardError('ROLLBACK_UNAVAILABLE', `Trash blob missing for ${entryId}`);
      }
      const actualHash = sha256File(blobPath);
      if (actualHash !== entry.sha256) {
        throw new ActionGuardError('ROLLBACK_UNAVAILABLE', `Trash blob checksum mismatch for ${entryId}`, {
          expected: entry.sha256,
          actual: actualHash,
        });
      }
      const target = assertWithinRoot(entry.originalPath, rootAbs);
      if (existsSync(target.fullPath) && !force) {
        throw new ActionGuardError('VALIDATION_ERROR', `Refusing to overwrite existing file: ${entry.originalPath}`);
      }
      moveFileSync(blobPath, target.fullPath);
      entry.restoredAt = new Date().toISOString();
      saveManifest(manifest);
      return { ...entry, restoredPath: target.fullPath };
    },

    list() {
      return loadManifest().entries;
    },

    prune({ olderThanMs = 7 * 24 * 60 * 60 * 1000, nowMs = Date.now() } = {}) {
      const manifest = loadManifest();
      const kept = [];
      let removed = 0;
      for (const entry of manifest.entries) {
        const ageMs = nowMs - Date.parse(entry.deletedAt);
        if (ageMs >= olderThanMs) {
          rmSync(join(blobsDir, entry.entryId), { force: true });
          removed += 1;
        } else {
          kept.push(entry);
        }
      }
      manifest.entries = kept;
      saveManifest(manifest);
      return { removed, remaining: kept.length };
    },
  };
}
