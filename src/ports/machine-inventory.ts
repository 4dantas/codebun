import type { MachineHealth, TaskResourceLimits } from "../domain/execution-settings";

export interface MachineRecord {
  id: string;
  name: string;
  kind: "virtual" | "ssh" | "tls";
  enabled: boolean;
  assignment?: "automatic" | "on_request";
  freeSlots?: number;
  directAllowed?: boolean;
  health?: MachineHealth;
  runtime?: "krun" | "crun";
  installed?: string[];
}

export interface MachineInventory {
  preparePrivateCommand?(machineId: string, command: string, args: string[], directory?: string): {
    destination: string;
    operation: string;
    execute(secret: string): Promise<{ exitCode: number }>;
  };
  list(): MachineRecord[];
  refresh(): Promise<void>;
  limits(): TaskResourceLimits & {
    internet: boolean;
    lan: boolean;
  };
}
