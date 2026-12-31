import { watch as watchFiles, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { coalesceMs } from "./feature-slot";

export class PreferenceWatcher {
  private watcher?: FSWatcher;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly onChange: () => void) {}

  watch(path: string) {
    if (this.watcher) return;
    const watchedNames = [basename(path), basename(path) + "-wal"];
    this.watcher = watchFiles(dirname(path), (_event, name) => {
      if (name && !watchedNames.includes(String(name))) return;
      this.scheduleChange();
    });
    this.watcher.on("error", () => this.closeWatcher());
  }

  close() {
    this.closeWatcher();
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private closeWatcher() {
    this.watcher?.close();
    this.watcher = undefined;
  }

  private scheduleChange() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.onChange();
    }, coalesceMs);
  }
}
