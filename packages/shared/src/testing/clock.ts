// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Controllable clock utilities.
 *
 * The SafeBrowse pure-logic layers (session allocator, state machine, lifecycle
 * timers, token expiry) depend on the passage of time. To keep property tests
 * deterministic and cheap to run 100+ iterations, those layers take a {@link Clock}
 * instead of reading `Date.now()` / `setTimeout` directly.
 *
 * - {@link SystemClock} delegates to the real wall clock and host timers.
 * - {@link ControllableClock} is a fully deterministic fake: time only moves when
 *   the test advances it, and scheduled callbacks fire synchronously in due order.
 */

/** A cancellable handle returned when scheduling work on a {@link Clock}. */
export interface TimerHandle {
  /** Cancel the scheduled callback if it has not fired yet. */
  cancel(): void;
}

/** Abstraction over time so logic can be driven deterministically in tests. */
export interface Clock {
  /** Current time in epoch milliseconds. */
  now(): number;
  /**
   * Schedule `callback` to run after at least `delayMs` milliseconds of clock time.
   * Returns a handle that can cancel the pending callback.
   */
  setTimer(callback: () => void, delayMs: number): TimerHandle;
}

/** A {@link Clock} backed by the real system time and host timers. */
export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  setTimer(callback: () => void, delayMs: number): TimerHandle {
    const id = setTimeout(callback, delayMs);
    return {
      cancel(): void {
        clearTimeout(id);
      },
    };
  }
}

interface ScheduledTask {
  readonly id: number;
  /** Absolute epoch-ms time at which this task is due to fire. */
  readonly dueAt: number;
  readonly callback: () => void;
  cancelled: boolean;
}

/**
 * A deterministic, in-memory clock for tests. Time never advances on its own;
 * call {@link advance} (or {@link advanceTo} / {@link runAll}) to move it forward
 * and fire any timers that come due, in chronological order.
 */
export class ControllableClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private tasks: ScheduledTask[] = [];

  constructor(startMs = 0) {
    this.currentMs = startMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimer(callback: () => void, delayMs: number): TimerHandle {
    const delay = Math.max(0, delayMs);
    const task: ScheduledTask = {
      id: this.nextId++,
      dueAt: this.currentMs + delay,
      callback,
      cancelled: false,
    };
    this.tasks.push(task);
    return {
      cancel: () => {
        task.cancelled = true;
      },
    };
  }

  /**
   * Advance the clock by `deltaMs` milliseconds, firing every timer that becomes
   * due (in chronological order). Timers scheduled by fired callbacks are also
   * honored if they come due within the advanced window.
   */
  advance(deltaMs: number): void {
    if (deltaMs < 0) {
      throw new Error("ControllableClock.advance cannot move time backwards");
    }
    this.advanceTo(this.currentMs + deltaMs);
  }

  /** Advance the clock to an absolute epoch-ms `targetMs`, firing due timers. */
  advanceTo(targetMs: number): void {
    if (targetMs < this.currentMs) {
      throw new Error("ControllableClock.advanceTo cannot move time backwards");
    }
    // Fire tasks in due order until none remain that are due by targetMs.
    for (;;) {
      const next = this.nextDueTask(targetMs);
      if (next === undefined) {
        break;
      }
      this.currentMs = next.dueAt;
      this.removeTask(next.id);
      next.callback();
    }
    this.currentMs = targetMs;
  }

  /** Fire all remaining scheduled timers, advancing time to each in turn. */
  runAll(): void {
    for (;;) {
      const next = this.pendingTasks().sort((a, b) => a.dueAt - b.dueAt)[0];
      if (next === undefined) {
        break;
      }
      this.currentMs = Math.max(this.currentMs, next.dueAt);
      this.removeTask(next.id);
      next.callback();
    }
  }

  /** Number of not-yet-fired, not-cancelled timers. */
  pendingTimerCount(): number {
    return this.pendingTasks().length;
  }

  private pendingTasks(): ScheduledTask[] {
    return this.tasks.filter((t) => !t.cancelled);
  }

  private nextDueTask(byMs: number): ScheduledTask | undefined {
    return this.pendingTasks()
      .filter((t) => t.dueAt <= byMs)
      .sort((a, b) => a.dueAt - b.dueAt || a.id - b.id)[0];
  }

  private removeTask(id: number): void {
    this.tasks = this.tasks.filter((t) => t.id !== id);
  }
}
