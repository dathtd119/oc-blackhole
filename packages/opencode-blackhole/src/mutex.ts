// Per-session pipeline mutex.
//
// Contract: at most one worker sequence runs per session; a trigger while one
// is active is SKIPPED (never deep-queued). The mutex is therefore a plain
// acquisition set, not a queue — `tryAcquire` fails fast and the caller simply
// does not start an overlapping run.

export class SessionMutex {
  private readonly active = new Set<string>();

  /** Acquire the pipeline slot for a session; false when already running. */
  tryAcquire(sessionId: string): boolean {
    if (this.active.has(sessionId)) return false;
    this.active.add(sessionId);
    return true;
  }

  /** Release the pipeline slot; must be called in the run's `finally`. */
  release(sessionId: string): void {
    this.active.delete(sessionId);
  }

  isActive(sessionId: string): boolean {
    return this.active.has(sessionId);
  }
}