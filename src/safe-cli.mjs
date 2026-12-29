import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { ActionGuardError } from './errors.mjs';

const SHELL_METACHAR = /[;|&`<>\\\r\n\0]|\$\(/;

/**
 * Resolves targetPath relative to rootDir and guarantees the canonical real path
 * stays inside rootDir (including when the leaf file does not exist yet).
 */
export function assertWithinRoot(targetPath, rootDir) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    throw new ActionGuardError('PATH_ESCAPE', 'Target path must be a non-empty string.');
  }
  if (targetPath.includes('\0')) {
    throw new ActionGuardError('PATH_ESCAPE', 'Target path must not contain NUL bytes.');
  }
  const rootAbs = resolve(rootDir);
  if (!existsSync(rootAbs)) {
    throw new ActionGuardError('PATH_ESCAPE', `Root directory does not exist: ${rootAbs}`);
  }
  const rootReal = realpathSync(rootAbs);
  const candidate = isAbsolute(targetPath) ? resolve(targetPath) : resolve(rootReal, targetPath);

  const checkCanonical = (actual) => {
    const rel = relative(rootReal, actual);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new ActionGuardError('PATH_ESCAPE', `Path escapes workspace root: ${targetPath}`, {
        targetPath,
      });
    }
    return { fullPath: actual, relativePath: rel.split(sep).join('/') };
  };

  if (existsSync(candidate)) {
    return checkCanonical(realpathSync(candidate));
  }

  // Walk upward to the deepest existing ancestor to defend against symlinked parent directories.
  let ancestor = dirname(candidate);
  const tail = [candidate.slice(ancestor.length + 1)];
  while (!existsSync(ancestor) && ancestor !== dirname(ancestor)) {
    const parent = dirname(ancestor);
    tail.unshift(ancestor.slice(parent.length + 1));
    ancestor = parent;
  }
  const realAncestor = realpathSync(ancestor);
  return checkCanonical(resolve(realAncestor, ...tail));
}

/**
 * Validates argv execution without invoking a shell.
 */
export function assertSafeArgv(binary, args = [], options = {}) {
  const { allowlist = [], workspaceRoot = null, pathArgIndices = [] } = options;

  if (typeof binary !== 'string' || binary.trim() === '') {
    throw new ActionGuardError('UNSAFE_COMMAND', 'Binary name must be a non-empty string.');
  }
  if (SHELL_METACHAR.test(binary)) {
    throw new ActionGuardError('UNSAFE_COMMAND', `Binary contains forbidden shell characters: ${binary}`);
  }
  if (!Array.isArray(allowlist) || allowlist.length === 0) {
    throw new ActionGuardError('UNSAFE_COMMAND', 'An explicit binary allowlist is required.');
  }
  if (!allowlist.includes(binary)) {
    throw new ActionGuardError('UNSAFE_COMMAND', `Binary "${binary}" is not in allowlist.`, {
      binary,
      allowlist,
    });
  }
  if (!Array.isArray(args)) {
    throw new ActionGuardError('UNSAFE_COMMAND', 'Arguments must be passed as an array.');
  }

  const sanitizedArgs = args.map((raw, index) => {
    const value = String(raw);
    if (SHELL_METACHAR.test(value)) {
      throw new ActionGuardError('UNSAFE_COMMAND', `Argument #${index} contains forbidden shell characters.`, {
        index,
      });
    }
    return value;
  });

  if (workspaceRoot && pathArgIndices.length > 0) {
    for (const index of pathArgIndices) {
      if (index < sanitizedArgs.length) {
        assertWithinRoot(sanitizedArgs[index], workspaceRoot);
      }
    }
  }

  return { binary, args: sanitizedArgs };
}
