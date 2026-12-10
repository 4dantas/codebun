const historySize = 512;
const noChanges: ReadonlySet<string> = new Set();

export class ChangedKeys {
  private readonly keysByWrite = new Array<string>(historySize);
  private writeCount = 0;

  get version() {
    return this.writeCount;
  }

  mark(key: string) {
    this.keysByWrite[this.writeCount++ % historySize] = key;
  }

  since(version: number): ReadonlySet<string> | undefined {
    if (this.writeCount === version) return noChanges;
    if (this.writeCount - version > historySize) return undefined;
    const changedKeys = new Set<string>();
    for (let write = version; write < this.writeCount; write++) {
      const key = this.keysByWrite[write % historySize]!;
      changedKeys.delete(key);
      changedKeys.add(key);
    }
    return changedKeys;
  }
}
