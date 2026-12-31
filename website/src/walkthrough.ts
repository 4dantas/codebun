const STEP_DURATION_MS = 6500;

function enableCoupon(button: HTMLButtonElement) {
  const applyLabel = button.textContent;
  const total = button.parentElement!.querySelector("output")!;
  button.addEventListener("click", () => {
    const isApplied = button.getAttribute("aria-pressed") !== "true";
    button.setAttribute("aria-pressed", String(isApplied));
    button.textContent = isApplied ? button.dataset.remove! : applyLabel;
    total.textContent = isApplied ? "$0.00" : "$30.00";
  });
}

function enableComparison(compare: HTMLElement) {
  const choices = compare.querySelectorAll<HTMLButtonElement>("button");
  compare.hidden = false;
  choices.forEach((choice) => {
    choice.addEventListener("click", () => {
      compare.parentElement!.dataset.mode = choice.dataset.mode;
      choices.forEach((button) =>
        button.setAttribute("aria-pressed", String(choice === button)),
      );
    });
  });
}

function updatePlaybackButton(playback: HTMLButtonElement, shouldPlay: boolean, isLast: boolean) {
  const action = shouldPlay ? "pause" : isLast ? "restart" : "play";
  playback.querySelector("span")!.textContent = playback.dataset[action]!;
  playback
    .querySelector("path")!
    .setAttribute(
      "d",
      shouldPlay ? "M4 3H8V17H4ZM12 3H16V17H12Z" : "M5 3L17 10L5 17Z",
    );
}

export function enableWalkthrough(walkthrough: HTMLElement) {
  const frames = Array.from(
    walkthrough.querySelectorAll<HTMLElement>(".frame"),
  );
  const track = Array.from(walkthrough.querySelectorAll(".track button"));
  const controls = walkthrough.querySelector<HTMLElement>(".transport")!;
  const playback = controls.querySelector<HTMLButtonElement>(".playback")!;
  const previous = controls.querySelector<HTMLButtonElement>(".previous")!;
  const next = controls.querySelector<HTMLButtonElement>(".next")!;
  const last = frames.length - 1;
  let active = 0;
  let timer: number | undefined;

  function displayStep(index: number, shouldPlay = false) {
    window.clearTimeout(timer);
    active = index;
    frames.forEach((frame, position) => {
      frame.hidden = active !== position;
      track[position].setAttribute("aria-pressed", String(active === position));
    });
    previous.disabled = active === 0;
    next.disabled = active === last;
    timer = shouldPlay
      ? window.setTimeout(advancePlayback, STEP_DURATION_MS)
      : undefined;
    updatePlaybackButton(playback, shouldPlay, active === last);
  }

  function advancePlayback() {
    displayStep(active + 1, active + 1 < last);
  }

  function togglePlayback() {
    if (timer !== undefined) displayStep(active);
    else displayStep(active === last ? 0 : active, true);
  }

  function connectControls() {
    track.forEach((button, index) =>
      button.addEventListener("click", () => displayStep(index)),
    );
    previous.addEventListener("click", () => displayStep(active - 1));
    next.addEventListener("click", () => displayStep(active + 1));
    playback.addEventListener("click", togglePlayback);
    walkthrough
      .querySelectorAll<HTMLButtonElement>("button.coupon")
      .forEach(enableCoupon);
    walkthrough
      .querySelector(".theater")!
      .addEventListener("click", () => displayStep(active));
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) displayStep(active);
    });
  }

  walkthrough
    .querySelectorAll<HTMLElement>(".compare")
    .forEach(enableComparison);
  connectControls();
  displayStep(0);
  walkthrough.querySelector(".theater")!.setAttribute("aria-live", "polite");
  controls.hidden = false;
  walkthrough.classList.add("ready");
}
