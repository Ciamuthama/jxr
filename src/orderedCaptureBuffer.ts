export type SequencedCapture = {
  sequence: number;
};

export class OrderedCaptureBuffer<T extends SequencedCapture> {
  private nextSequence = 1;
  private readonly pending = new Map<number, T>();

  push(capture: T) {
    if (capture.sequence < this.nextSequence) return [];

    this.pending.set(capture.sequence, capture);
    const ready: T[] = [];
    while (this.pending.has(this.nextSequence)) {
      ready.push(this.pending.get(this.nextSequence)!);
      this.pending.delete(this.nextSequence);
      this.nextSequence += 1;
    }
    return ready;
  }
}
