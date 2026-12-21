/**
 * Helper factories for common background trigger patterns ({@link every}, {@link onFileChange}).
 *
 * Port of `google.antigravity.triggers.helpers` (v0.1.24).
 *
 * @module triggers/helpers
 */

import fs from "node:fs";
import path from "node:path";
import { FileChange, FileChangeKind, Trigger, TriggerContext } from "./triggers.js";

/**
 * Sleeps for `ms` milliseconds unless `signal` aborts first.
 * Resolves to `true` if the full interval elapsed, or `false` if cancelled early.
 */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Creates a periodic {@link Trigger} that invokes `callback(ctx)` every `intervalSeconds`
 * seconds until `ctx.signal` is aborted.
 *
 * The next interval begins after the previous `callback` invocation settles, preventing
 * overlapping executions.
 *
 * @param intervalSeconds - Positive, finite interval in seconds between invocations.
 * @param callback - Sync or async handler executed on each tick.
 * @returns A tagged {@link Trigger} named `every_<intervalSeconds>s`.
 * @throws {RangeError} If `intervalSeconds` is not finite or is `<= 0`.
 *
 * @example
 * ```ts
 * import { triggers } from "@lukehutch/agy-ts-api";
 *
 * const heartbeat = triggers.every(60, async (ctx) => {
 *   await ctx.send("Periodic health check: summarize any pending tasks.");
 * });
 * ```
 */
export function every(
  intervalSeconds: number,
  callback: (ctx: TriggerContext) => Promise<void> | void,
): Trigger {
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
    throw new RangeError(`intervalSeconds must be positive, got ${intervalSeconds}`);
  }
  const fn: Trigger = async (ctx: TriggerContext) => {
    while (!ctx.signal.aborted) {
      const ok = await sleepAbortable(intervalSeconds * 1000, ctx.signal);
      if (!ok || ctx.signal.aborted) break;
      await callback(ctx);
    }
  };
  fn.__isTrigger__ = true;
  fn.triggerName = `every_${intervalSeconds}s`;
  return fn;
}

/**
 * Creates a filesystem-watching {@link Trigger} backed by Node's `fs.watch` that invokes
 * `callback(ctx, changes)` with debounced, normalized {@link FileChange} batches.
 *
 * Takes an initial directory/file snapshot to distinguish {@link FileChangeKind.ADDED},
 * {@link FileChangeKind.MODIFIED}, and {@link FileChangeKind.DELETED} events, coalesces
 * rapid bursts per path within `debounceMs`, serializes callback invocations, and cleanly
 * closes the watcher when `ctx.signal` aborts.
 *
 * @param watchPath - File or directory path to monitor (resolved relative to `process.cwd()`).
 * @param callback - Handler invoked with `(ctx, changes)` after each debounced batch.
 * @param options - Optional watcher configuration:
 *   - `debounceMs`: Coalescing window in milliseconds (defaults to `50`).
 *   - `recursive`: Whether to watch subdirectories recursively (defaults to `true` when `watchPath` is a directory).
 * @returns A tagged {@link Trigger} named `on_file_change_<basename>`.
 *
 * @example
 * ```ts
 * import { triggers } from "@lukehutch/agy-ts-api";
 *
 * const watchSrc = triggers.onFileChange(
 *   "./src",
 *   async (ctx, changes) => {
 *     const summary = changes.map((c) => `${c.kind}: ${c.path}`).join("\n");
 *     await ctx.send(`Source files changed:\n${summary}`);
 *   },
 *   { debounceMs: 200, recursive: true },
 * );
 * ```
 */
export function onFileChange(
  watchPath: string,
  callback: (ctx: TriggerContext, changes: readonly FileChange[]) => Promise<void> | void,
  options?: { debounceMs?: number; recursive?: boolean },
): Trigger {
  const resolved = path.resolve(watchPath);
  const debounceMs = options?.debounceMs ?? 50;

  const fn: Trigger = async (ctx: TriggerContext) => {
    const knownFiles = new Set<string>();
    const isDir = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory();
    if (isDir) {
      for (const entry of fs.readdirSync(resolved)) {
        knownFiles.add(path.join(resolved, entry));
      }
    } else if (fs.existsSync(resolved)) {
      knownFiles.add(resolved);
    }

    await new Promise<void>((resolvePromise, rejectPromise) => {
      if (ctx.signal.aborted) {
        resolvePromise();
        return;
      }

      const pending = new Map<string, FileChangeKind>();
      let flushTimer: ReturnType<typeof setTimeout> | null = null;
      let flushing = Promise.resolve();

      const flush = () => {
        flushTimer = null;
        if (pending.size === 0 || ctx.signal.aborted) return;
        const batch = [...pending.entries()].map(
          ([p, kind]) => new FileChange({ kind, path: p }),
        );
        pending.clear();
        flushing = flushing
          .then(() => callback(ctx, batch))
          .catch((err) => {
            console.error(`onFileChange callback error for ${resolved}:`, err);
          });
      };

      let watcher: fs.FSWatcher;
      try {
        watcher = fs.watch(
          resolved,
          { recursive: options?.recursive ?? isDir },
          (_eventType, filename) => {
            if (ctx.signal.aborted) return;
            const targetPath = filename
              ? isDir
                ? path.join(resolved, String(filename))
                : resolved
              : resolved;
            const exists = fs.existsSync(targetPath);
            let kind: FileChangeKind;
            if (!exists) {
              knownFiles.delete(targetPath);
              kind = FileChangeKind.DELETED;
            } else if (!knownFiles.has(targetPath)) {
              knownFiles.add(targetPath);
              kind = FileChangeKind.ADDED;
            } else {
              kind = FileChangeKind.MODIFIED;
            }
            pending.set(targetPath, kind);
            if (flushTimer) clearTimeout(flushTimer);
            flushTimer = setTimeout(flush, debounceMs);
          },
        );
      } catch (err) {
        rejectPromise(err);
        return;
      }

      const onAbort = () => {
        if (flushTimer) clearTimeout(flushTimer);
        try {
          watcher.close();
        } catch {
          // ignore
        }
        flushing.finally(() => resolvePromise());
      };

      watcher.on("error", (err) => {
        if (ctx.signal.aborted) return;
        ctx.signal.removeEventListener("abort", onAbort);
        try {
          watcher.close();
        } catch {
          // ignore
        }
        rejectPromise(err);
      });

      ctx.signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  fn.__isTrigger__ = true;
  fn.triggerName = `on_file_change_${path.basename(resolved)}`;
  return fn;
}
