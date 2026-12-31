/// <reference path="./recipe.d.ts" />
import containerfile from "./Containerfile" with { type: "text" };
import containerIgnore from "./.containerignore" with { type: "text" };
import chromiumPolicy from "./chromium-policy.json" with { type: "text" };
import openboxConfig from "./openbox.xml" with { type: "text" };
import cargoManifest from "./guest/Cargo.toml" with { type: "text" };
import cargoLock from "./guest/Cargo.lock" with { type: "text" };
import agentPauseSource from "./guest/src/agent_pause.rs" with { type: "text" };
import archiveSource from "./guest/src/archive.rs" with { type: "text" };
import browserModSource from "./guest/src/browser/mod.rs" with { type: "text" };
import browserPipeSource from "./guest/src/browser/pipe.rs" with { type: "text" };
import browserSecretSource from "./guest/src/browser/secret.rs" with { type: "text" };
import channelSource from "./guest/src/channel.rs" with { type: "text" };
import displayAuthorizationSource from "./guest/src/display/authorization.rs" with { type: "text" };
import displayClipboardSource from "./guest/src/display/clipboard.rs" with { type: "text" };
import displayInputSource from "./guest/src/display/input.rs" with { type: "text" };
import displayModSource from "./guest/src/display/mod.rs" with { type: "text" };
import displayPixelsSource from "./guest/src/display/pixels.rs" with { type: "text" };
import filesSource from "./guest/src/files.rs" with { type: "text" };
import mainSource from "./guest/src/main.rs" with { type: "text" };
import processSource from "./guest/src/process.rs" with { type: "text" };
import protocolSource from "./guest/src/protocol.rs" with { type: "text" };
import socksSource from "./guest/src/socks.rs" with { type: "text" };
import streamSource from "./guest/src/stream.rs" with { type: "text" };

export const autopilotRecipe: Readonly<Record<string, string>> = {
  "Containerfile": containerfile,
  ".containerignore": containerIgnore,
  "chromium-policy.json": chromiumPolicy as unknown as string,
  "openbox.xml": openboxConfig as unknown as string,
  "guest/Cargo.toml": cargoManifest,
  "guest/Cargo.lock": cargoLock,
  "guest/src/agent_pause.rs": agentPauseSource,
  "guest/src/archive.rs": archiveSource,
  "guest/src/browser/mod.rs": browserModSource,
  "guest/src/browser/pipe.rs": browserPipeSource,
  "guest/src/browser/secret.rs": browserSecretSource,
  "guest/src/channel.rs": channelSource,
  "guest/src/display/authorization.rs": displayAuthorizationSource,
  "guest/src/display/clipboard.rs": displayClipboardSource,
  "guest/src/display/input.rs": displayInputSource,
  "guest/src/display/mod.rs": displayModSource,
  "guest/src/display/pixels.rs": displayPixelsSource,
  "guest/src/files.rs": filesSource,
  "guest/src/main.rs": mainSource,
  "guest/src/process.rs": processSource,
  "guest/src/protocol.rs": protocolSource,
  "guest/src/socks.rs": socksSource,
  "guest/src/stream.rs": streamSource,
};

export const guestLaunchArguments: readonly string[] = [
  "--read-only",
  "--cap-drop=all",
  "--cap-add=setuid,setgid,kill,chown,dac_override",
  "--security-opt=no-new-privileges",
  "--tmpfs", "/tmp:rw,nodev,nosuid,size=256m,mode=1777",
  "--tmpfs", "/home:rw,nodev,nosuid,size=768m,mode=0755",
  "--tmpfs", "/run:rw,nodev,nosuid,size=64m,mode=0755",
  "--tmpfs", "/var/lib/xkb:rw,nodev,nosuid,size=8m,mode=0755",
];
