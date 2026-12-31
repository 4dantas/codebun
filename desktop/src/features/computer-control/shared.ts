import type { ComputerControlMode } from "../api/host";

export interface ComputerControlSettings {
  mode: ComputerControlMode;
  sharesDesktop: boolean;
  isSupported: boolean;
}

export interface Requests {
  settings: { input: undefined; output: ComputerControlSettings };
  setMode: { input: { mode: ComputerControlMode }; output: ComputerControlSettings };
  setSharing: { input: { sharesDesktop: boolean }; output: ComputerControlSettings };
}
