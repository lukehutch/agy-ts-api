/**
 * Hierarchical key-value store for extensibility contexts (`ToolContext`, `HookContext`).
 *
 * Port of `google.antigravity.utils.state`.
 */

/**
 * Hierarchical key-value state store supporting lexical parent inheritance,
 * copy-on-write local updates, and FIFO async critical-section serialization.
 *
 * Reads traverse up the {@link parent} chain, while writes and deletions apply
 * only to this store instance.
 */
export class StateStore {
  /** Optional parent store consulted when a key is not present locally. */
  readonly parent: StateStore | null;
  private readonly store = new Map<string, unknown>();
  private lockChain: Promise<void> = Promise.resolve();

  /**
   * Creates a new `StateStore`, optionally inheriting read lookups from a parent store.
   *
   * @param parent - Parent store to fall back to on read operations, or `null` for a root store.
   */
  constructor(parent: StateStore | null = null) {
    this.parent = parent;
  }

  /**
   * Retrieves the value associated with `key`, walking up the parent chain if needed.
   *
   * @typeParam T - Expected value type.
   * @param key - State key to look up.
   * @returns The stored value, or `undefined` if the key does not exist in this store or any ancestor.
   */
  getState<T = unknown>(key: string): T | undefined;
  /**
   * Retrieves the value associated with `key`, walking up the parent chain and falling back to `defaultValue`.
   *
   * @typeParam T - Expected value type.
   * @param key - State key to look up.
   * @param defaultValue - Value returned when `key` is not found in this store or any ancestor.
   * @returns The stored value if found; otherwise `defaultValue`.
   */
  getState<T = unknown>(key: string, defaultValue: T): T;
  getState<T = unknown>(key: string, defaultValue?: T): T | undefined {
    if (this.store.has(key)) {
      return this.store.get(key) as T;
    }
    if (this.parent !== null) {
      return this.parent.getState(key, defaultValue as T);
    }
    return defaultValue;
  }

  /**
   * Sets a key-value entry in this local store without modifying any parent store.
   *
   * @typeParam T - Value type.
   * @param key - State key to write.
   * @param value - Value to store locally.
   */
  setState<T = unknown>(key: string, value: T): void {
    this.store.set(key, value);
  }

  /**
   * Checks whether `key` exists in this store or any ancestor store.
   *
   * @param key - State key to test.
   * @returns `true` if the key is defined locally or in an ancestor; otherwise `false`.
   */
  hasState(key: string): boolean {
    if (this.store.has(key)) {
      return true;
    }
    return this.parent !== null ? this.parent.hasState(key) : false;
  }

  /**
   * Removes `key` from this local store only (ancestor bindings, if any, remain intact).
   *
   * @param key - State key to delete locally.
   * @returns `true` if a local entry existed and was removed; otherwise `false`.
   */
  deleteState(key: string): boolean {
    return this.store.delete(key);
  }

  /**
   * Returns all distinct state keys visible from this store, including keys inherited from ancestors.
   *
   * @returns Array of unique state keys.
   */
  keys(): string[] {
    const out = new Set<string>(this.store.keys());
    if (this.parent) {
      for (const k of this.parent.keys()) {
        out.add(k);
      }
    }
    return [...out];
  }

  /**
   * Atomically updates a value in this local state store.
   * If the key exists only in a parent store, the parent value is passed
   * to `updaterFn` and the updated value is stored locally without mutating parent.
   *
   * @typeParam T - Value type.
   * @param key - State key to read and update locally.
   * @param updaterFn - Pure transform receiving the current value (or `defaultValue`) and returning the new value.
   * @param defaultValue - Fallback value passed to `updaterFn` when `key` is absent from this store and ancestors.
   * @returns The updated value stored locally.
   */
  updateState<T = unknown>(
    key: string,
    updaterFn: (current: T) => T,
    defaultValue?: T,
  ): T {
    const current = this.getState<T>(key, defaultValue as T);
    const updated = updaterFn(current);
    this.store.set(key, updated);
    return updated;
  }

  /**
   * Serializes async critical sections operating on this store in FIFO order.
   *
   * @typeParam T - Return type of the critical section.
   * @param fn - Synchronous or asynchronous callback executed exclusively with respect to other `withLock` callers.
   * @returns Promise resolving to the return value of `fn`.
   */
  async withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const previous = this.lockChain;
    let release!: () => void;
    this.lockChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
