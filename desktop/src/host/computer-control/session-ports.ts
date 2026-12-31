import type { AutomaticPermissions } from "./automatic-permissions";
import type { PermissionAnswer, Permission } from "../../../../src/domain/types";
import type { ComputerControlState } from "../../../../src/domain/computer-control/types";
import { noticeTiming } from "./start-notice";
import { type OpenComputerHelper } from "./helper-process";


export const sessionTiming = { ...noticeTiming, idleBeforeReturnMs: 5_000, guideWaitMs: 30_000, gapNoticeMs: 800 };

export interface SessionPorts {
  actorId: string;
  agent: Pick<ComputerControlState, "agent" | "engine">;
  canStartWithNotice(): boolean;
  sharesDesktop: boolean;
  openHelper: OpenComputerHelper;
  timing: typeof sessionTiming;
  automatic: AutomaticPermissions;
  requestPermission(request: Omit<Permission, "actorId">): Promise<PermissionAnswer>;
  findPermission(id: string): Permission | undefined;
  denyPermission(id: string): void;
  duringInput<Outcome>(send: () => Promise<Outcome>): Promise<Outcome>;
  changed(): void;
  ended(byPerson: boolean): void;
}
