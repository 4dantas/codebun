export class TarReader {
  private pending = Buffer.alloc(0);
  private expanded = 0;

  constructor(
    private readonly chunks: AsyncIterator<Buffer | string>,
    private readonly signal: AbortSignal,
    private readonly maxBytes: number,
  ) {}

  private async readChunk() {
    this.signal.throwIfAborted();
    const read = await this.chunks.next();
    this.signal.throwIfAborted();
    if (read.done) return false;
    const chunk = Buffer.from(read.value);
    this.expanded += chunk.length;
    if (this.expanded > this.maxBytes)
      throw new Error("Expanded bundle exceeds its size limit");
    this.pending = this.pending.length
      ? Buffer.concat([this.pending, chunk])
      : chunk;
    return true;
  }

  async take(size: number) {
    while (this.pending.length < size) {
      if (!(await this.readChunk())) throw new Error("Truncated tar archive");
    }
    const taken = this.pending.subarray(0, size);
    this.pending = this.pending.subarray(size);
    return taken;
  }

  async assertOnlyPaddingRemains() {
    do {
      if (this.pending.some((byte) => byte !== 0))
        throw new Error("Data after tar terminator");
      this.pending = Buffer.alloc(0);
    } while (await this.readChunk());
  }
}
