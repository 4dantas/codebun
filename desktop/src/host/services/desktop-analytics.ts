import type { Preferences } from "../../../../src/ports/persistence";
import { desktopOpenPath } from "../../contracts/desktop-analytics";

const legacyConsentKey = "analytics:consented-endpoint";
const defaultEndpoint =
  "https://codebun-desktop-analytics.brunomenesessousa-5d8.workers.dev" + desktopOpenPath;
const deliveryTimeoutMs = 5000;

export function clearLegacyAnalyticsConsent(store: Pick<Preferences, "preference" | "deletePreference">) {
  if (store.preference(legacyConsentKey) !== undefined)
    store.deletePreference(legacyConsentKey);
}

export function createDesktopAnalytics(address?: string) {
  const configuredAddress = address || defaultEndpoint;
  if (!URL.canParse(configuredAddress)) return;
  const endpoint = new URL(configuredAddress);
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    return;
  return new DesktopAnalytics(endpoint.href);
}

export class DesktopAnalytics {
  private promptWindow?: number;
  private hasSent = false;

  constructor(
    private readonly endpoint: string,
    private readonly deliver: (url: string, options: RequestInit) => Promise<Response> = fetch,
  ) {}

  claimPrompt(windowId: number) {
    if (this.promptWindow !== undefined) return false;
    this.promptWindow = windowId;
    return true;
  }

  async countOpening(windowId: number, consent: unknown) {
    if (consent !== true || this.promptWindow !== windowId || this.hasSent) return;
    this.hasSent = true;
    try {
      const response = await this.deliver(this.endpoint, {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(deliveryTimeoutMs),
      });
      await response.body?.cancel();
    } catch {
      return;
    }
  }
}
