
import { SessionChannel } from "./session-channel";
import { ControlHandover } from "./control-handover";
import { ScreenWatcher } from "./screen-watcher";

export interface SessionParts {
  channel: SessionChannel;
  handover: ControlHandover;
  watcher: ScreenWatcher;
}
