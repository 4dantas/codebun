import { isComputerControlSupported, isDesktopShared, readComputerControlMode, type FeatureService } from "../api/host";
import type { ComputerControlSettings, Requests } from "./shared";

const modePreference = "mode";
const sharingPreference = "sharesDesktop";

const service: FeatureService<Requests> = (context) => {
  const readSettings = (): ComputerControlSettings => ({
    mode: readComputerControlMode(context.preference(modePreference)),
    sharesDesktop: isDesktopShared(context.preference(sharingPreference)),
    isSupported: isComputerControlSupported(process.platform, process.env),
  });
  return {
    handlers: {
      settings: readSettings,
      setMode: ({ mode }) => {
        context.setPreference(modePreference, readComputerControlMode(mode));
        return readSettings();
      },
      setSharing: ({ sharesDesktop }) => {
        context.setPreference(sharingPreference, sharesDesktop === false ? "0" : "1");
        return readSettings();
      },
    },
  };
};
export default service;
