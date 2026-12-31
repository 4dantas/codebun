export function selectAutopilotPlatform(platform: string): "linux" | "unsupported" {
  switch (platform) {
    case "linux": return "linux";
    case "darwin":
    case "win32":
    default: return "unsupported";
  }
}
