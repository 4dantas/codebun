import { createRoot } from "react-dom/client";
import { useState } from "react";
import "./design/index.css";
import "./root/remote.css";
import "./design/appearance";
import { registerAgentIcons } from "./design/agents";
import { boot } from "./host/store";
import { useRemoteConnection } from "./host/remote-bridge";
import { i18n, t } from "./i18n";
import { localeTag } from "../../../src/presentation/format";
import { detectLocale } from "../../../src/i18n";
import { Button, EmptyState, ErrorArt, Logo, Spinner } from "./design";
import { RemoteApp } from "./root/RemoteApp";

registerAgentIcons(
  import.meta.glob<string>("../../../assets/providers/*.svg", {
    eager: true,
    query: "?url",
    import: "default",
  }),
);
const root = createRoot(document.getElementById("root")!);
document.documentElement.classList.add("remote-client");
i18n.setLocale(detectLocale(navigator.language));
document.documentElement.lang = localeTag(i18n.locale);
await i18n.ready();
function Retry({ error }: { error: unknown }) {
  const [busy, setBusy] = useState(false);
  const revoked = useRemoteConnection() === "revoked";
  return (
    <main className="remote-app">
      <EmptyState
        illustration={<ErrorArt />}
        title={t("remote.bootFailed")}
        text={
          revoked ? (
            t("remote.revoked")
          ) : (
            <span role="alert">
              {error instanceof Error ? error.message : String(error)}
            </span>
          )
        }
        actions={
          <Button
            variant="primary"
            loading={busy}
            onClick={() => {
              setBusy(true);
              void startRemotePage().finally(() => setBusy(false));
            }}
          >
            {t("remote.retry")}
          </Button>
        }
      />
    </main>
  );
}
async function startRemotePage() {
  try {
    await boot();
    await i18n.ready();
    root.render(<RemoteApp />);
  } catch (error) {
    root.render(<Retry error={error} />);
  }
}
root.render(
  <main className="remote-app remote-boot">
    <Logo size={28} />
    <p role="status" className="flex items-center gap-2 text-muted">
      <Spinner />
      {t("remote.connecting")}
    </p>
  </main>,
);
void startRemotePage();
