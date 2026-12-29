/**
 * Lets the extension stop work that a worker thread has already started.
 *
 * A busy worker cannot receive messages, so this is the one place where threads share memory.
 * These rules keep it safe:
 *
 * - Only the extension writes to a flag. Workers only read it.
 * - Every operation gets a new flag, so stopping one never affects another.
 * - A flag changes once, from 0 to 1. It is never reset or used again.
 *
 * Everything else moves between threads in messages.
 *
 * @module
 */
import type { IsCancelled } from './scan.ts';

/** The shared memory of one flag. Send it to a worker in a message. */
export type CancellationMemory = Int32Array<SharedArrayBuffer>;

/** Cancels one operation. Belongs to the extension. */
export class CancellationFlag {
  readonly memory: CancellationMemory = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

  get isCancelled(): boolean {
    return Atomics.load(this.memory, 0) !== 0;
  }

  cancel(): void {
    Atomics.store(this.memory, 0, 1);
  }
}

/** Creates the function that a worker uses to check whether its operation was cancelled. */
export function createCancellationCheck(memory: CancellationMemory): IsCancelled {
  return () => Atomics.load(memory, 0) !== 0;
}
