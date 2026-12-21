import { downloads, packages, releases } from "./locales/en/downloads";
import { suggestedPlatform } from "./platform";

const RELEASE_TIMEOUT_MS = 5000;

async function loadReleaseFiles() {
  try {
    const response = await fetch(
      "https://api.github.com/repos/4dantas/codebun/releases/latest",
      {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(RELEASE_TIMEOUT_MS),
      },
    );
    if (!response.ok) return;
    const release = await response.json();
    if (!Array.isArray(release.assets)) return;
    return new Set<string>(
      release.assets.map((asset: { name: string }) => asset.name),
    );
  } catch {
    return;
  }
}

function showPackage(
  panel: HTMLElement,
  archive: string,
  files: Set<string> | undefined,
) {
  const isAvailable = files?.has(archive) === true;
  const download = panel.querySelector<HTMLAnchorElement>(".download")!;
  download.hidden = !isAvailable;
  if (isAvailable) download.href = releases + "/download/" + archive;
  const status = panel.querySelector<HTMLElement>(".release-status")!;
  status.hidden = isAvailable;
  status.textContent = files ? downloads.missing : downloads.offline;
  const snippet = panel.querySelector<HTMLElement>(".snippet");
  if (snippet) snippet.hidden = !!files && !isAvailable;
  panel.querySelector<HTMLElement>(".instructions")!.hidden =
    !!files && !isAvailable;
}

export function enableInstaller(root: HTMLElement) {
  const choices = root.querySelectorAll<HTMLInputElement>("input");
  const latest = root.querySelector<HTMLAnchorElement>(".latest")!;
  const builds = root.querySelector<HTMLAnchorElement>(".builds")!;
  let files: Set<string> | undefined;
  let hasChecked = false;

  function selectPackage() {
    const chosen = root.querySelector<HTMLInputElement>("input:checked")?.value;
    const target = packages.find((entry) => entry.platform === chosen);
    root.querySelector<HTMLElement>(".choose-platform")!.hidden = !!target;
    root.querySelectorAll<HTMLElement>("[data-platform]").forEach((panel) => {
      panel.hidden = panel.dataset.platform !== chosen;
      if (!panel.hidden && target && hasChecked)
        showPackage(panel, target.archive, files);
    });
    const isAvailable = target && files?.has(target.archive);
    builds.hidden = !target || !files || !!isAvailable;
    latest.classList.toggle("primary", !isAvailable && builds.hidden);
    latest.textContent = isAvailable ? downloads.all : downloads.latest;
  }

  async function checkRelease() {
    files = await loadReleaseFiles();
    hasChecked = true;
    selectPackage();
  }

  selectPackage();
  root.querySelector("fieldset")!.hidden = false;
  choices.forEach((choice) => choice.addEventListener("change", selectPackage));
  suggestedPlatform(navigator).then((platform) => {
    if (!platform || root.querySelector("input:checked")) return;
    choices.forEach((choice) => (choice.checked = choice.value === platform));
    selectPackage();
  });
  checkWhenVisible(root, checkRelease);
}

function checkWhenVisible(root: HTMLElement, checkRelease: () => void) {
  if (!("IntersectionObserver" in window)) {
    checkRelease();
    return;
  }
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      checkRelease();
    },
    { rootMargin: "400px" },
  );
  observer.observe(root);
}
