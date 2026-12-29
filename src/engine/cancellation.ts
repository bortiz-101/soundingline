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

/**
 * Cancels one operation. Only the extension creates and uses these objects.
 *
 * ```ts
 * const flag = new CancellationFlag();
 * const result = client.search(document, 'spec.replicas', flag);
 * flag.cancel(); // The promise now resolves to `undefined`.
 * ```
 */
export class CancellationFlag {
  /** Holds 0 until the operation is cancelled, then 1. */
  readonly memory: CancellationMemory = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

  get isCancelled(): boolean {
    return Atomics.load(this.memory, 0) !== 0;
  }

  /** Asks the worker to stop. This has no effect if the operation has already finished. */
  cancel(): void {
    Atomics.store(this.memory, 0, 1);
  }
}

/**
 * Creates a function that tells a worker whether its operation was cancelled.
 *
 * @param memory - The memory that arrived with the message.
 */
export function createCancellationCheck(memory: CancellationMemory): IsCancelled {
  return () => Atomics.load(memory, 0) !== 0;
}
