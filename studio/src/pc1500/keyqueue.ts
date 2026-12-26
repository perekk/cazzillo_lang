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

export const MIN_HOLD_CYCLES = 100000; // measured ROM minimum 50k, margin x2
export const MIN_GAP_CYCLES = 150000; // measured ROM minimum 100k, margin x1.5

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
