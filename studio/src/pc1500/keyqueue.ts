// Serialised key presses in emulated cycles.
//
// Measured on the A03 ROM: a key needs a solid hold (debounce)
// AND a release gap before the next key, or the ROM never sees
// the next press at all -- with no gap, MODE after ENTER is
// ignored and the machine stays in PRO, however long MODE is
// held. Fast clicking or a dilated browser frame rate produced
// exactly that. So the UI queues presses: one key at a time,
// minimum hold, minimum gap, however fast the user clicks.
import type { Pc1500 } from "./machine.ts";

// Measured on the A03 ROM, cycle-accurate, 8 timer-scan phases,
// typing + ENTER-then-MODE + MODE-MODE: hold 24k is flaky (6/8),
// 32k passes; gap 60k is flaky, 70k marginal, 80k passes with
// hold 40k. Overlap (next key down before previous up) never
// registers: the ROM wants an all-keys-up gap. 40k+80k = 120k
// cycles = 92 ms per key, half the previous 100k+150k.
export const MIN_HOLD_CYCLES = 40000;
export const MIN_GAP_CYCLES = 80000;

/** Emulated-time multiplier while typed keys are still queued:
 *  the ROM sees exactly the same hold/gap timing, but wall-clock
 *  lag stops accumulating when typing faster than 92 ms/key. */
export function catchUpFactor(backlog: number): number {
  return 1 + Math.min(3, Math.max(0, backlog));
}

interface QueuedKey {
  id: string;
  downAt: number;
  userReleased: boolean;
}

export class KeyQueue {
  private queue: QueuedKey[] = [];
  private active: QueuedKey | null = null;
  private gapUntil = 0;

  constructor(private machine: Pc1500) {}

  press(id: string): void {
    this.queue.push({ id, downAt: 0, userReleased: false });
    this.process();
  }

  release(id: string): void {
    // The release can arrive while the key is still queued behind
    // earlier presses: mark the oldest matching entry.
    if (this.active && this.active.id === id && !this.active.userReleased) {
      this.active.userReleased = true;
    } else {
      const q = this.queue.find((k) => k.id === id && !k.userReleased);
      if (q) q.userReleased = true;
    }
    this.process();
  }

  /** Keys waiting behind the active one. */
  get backlog(): number { return this.queue.length; }

  clear(): void {
    this.queue.length = 0;
    this.active = null;
    this.gapUntil = 0;
  }

  /** Call once per frame (and on press/release). Returns the id of
   *  a key that just went down, for status messages. */
  process(): string | null {
    const now = this.machine.cpu.cycles;
    if (
      this.active && this.active.userReleased &&
      now >= this.active.downAt + MIN_HOLD_CYCLES
    ) {
      this.machine.release(this.active.id);
      this.active = null;
      this.gapUntil = now + MIN_GAP_CYCLES;
    }
    if (!this.active && this.queue.length && now >= this.gapUntil) {
      this.active = this.queue.shift()!;
      this.active.downAt = now;
      this.machine.press(this.active.id);
      return this.active.id;
    }
    return null;
  }
}
