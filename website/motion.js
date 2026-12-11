(() => {
  const REVEAL_STAGGER_SECONDS = 0.1;
  const REVEALED_SELECTOR = "[data-motion-step], .section-head, .tabs, .desktop-window, .installation, .accordion, .closing-panel";
  const AGENT_STATUSES = { queued: ["chip-default", "Queued"], running: ["chip-warning", "Running"], done: ["chip-success", "Done"] };
  const TYPING_SECONDS = 1.3;
  const HANDOFF_GAP_SECONDS = 0.22;
  const PULSE_TRAVEL_SECONDS = 0.7;
  const PULSE_LENGTH = 0.14;
  const SHORTEST_TASK_SECONDS = 1.6;
  const TASK_GAP_SECONDS = 0.8;
  const REST_BETWEEN_DELEGATIONS_SECONDS = 2.6;
  const LIT_GRID_CELLS = 16;
  const showcase = document.querySelector(".showcase");
  const COPIED_FEEDBACK_MS = 1600;

  for (const copyButton of navigator.clipboard ? document.querySelectorAll(".copy-button") : []) {
    copyButton.hidden = false;
    copyButton.addEventListener("click", async () => {
      const command = copyButton.previousElementSibling.textContent.replace(/^\$ /gm, "");
      const copyStatus = copyButton.nextElementSibling;
      const didCopy = await navigator.clipboard.writeText(command).then(() => true, () => false);
      if (!didCopy) return;
      copyButton.classList.add("is-copied");
      copyStatus.textContent = "Copied";
      setTimeout(() => {
        copyButton.classList.remove("is-copied");
        copyStatus.textContent = "";
      }, COPIED_FEEDBACK_MS);
    });
  }

  for (const card of document.querySelectorAll(".card, .closing-panel")) {
    card.addEventListener("pointermove", (moveEvent) => {
      const bounds = card.getBoundingClientRect();
      card.style.setProperty("--pointer-x", moveEvent.clientX - bounds.left + "px");
      card.style.setProperty("--pointer-y", moveEvent.clientY - bounds.top + "px");
    });
  }

  function watchVisibility(elements, reactToVisibility) {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) reactToVisibility(entry.target, entry.isIntersecting);
    }, { threshold: 0.15 });
    for (const element of elements) observer.observe(element);
    return observer;
  }

  function moveToRandomCell(grid, litCell) {
    const cellSize = parseFloat(getComputedStyle(grid).getPropertyValue("--cell-size"));
    litCell.style.left = Math.floor(Math.random() * grid.clientWidth / cellSize) * cellSize + "px";
    litCell.style.top = Math.floor(Math.random() * grid.clientHeight / cellSize) * cellSize + "px";
  }

  function scatterLitCells(grid) {
    return Array.from({ length: LIT_GRID_CELLS }, () => {
      const litCell = document.createElement("i");
      litCell.className = "grid-cell";
      grid.append(litCell);
      moveToRandomCell(grid, litCell);
      return litCell;
    });
  }

  const gridPattern = document.querySelector(".grid-pattern");
  const litCells = scatterLitCells(gridPattern);

  if (!window.gsap) return;

  function lightCellsInTurn() {
    const glimmer = gsap.timeline();
    for (const litCell of litCells) {
      glimmer.fromTo(litCell, { opacity: 0 }, {
        keyframes: [{ opacity: gsap.utils.random(0.12, 0.38), duration: 3 }, { opacity: 0, duration: 4 }],
        ease: "sine.inOut", repeat: -1, onRepeat: moveToRandomCell, onRepeatParams: [gridPattern, litCell],
      }, gsap.utils.random(0, 7));
    }
    return glimmer;
  }

  function showAgentStatus(agentCard, [variant, label]) {
    const statusChip = agentCard.querySelector(".chip");
    statusChip.className = "chip " + variant;
    statusChip.lastElementChild.textContent = label;
  }

  function typePrompt(promptPill) {
    const typed = promptPill.querySelector(".prompt-typed");
    const untyped = promptPill.querySelector(".prompt-untyped");
    const sentence = typed.textContent + untyped.textContent;
    const writing = { letters: 0 };
    const showLetters = () => {
      typed.textContent = sentence.slice(0, Math.round(writing.letters));
      untyped.textContent = sentence.slice(Math.round(writing.letters));
    };
    return gsap.timeline()
      .fromTo(writing, { letters: 0 }, { letters: sentence.length, duration: TYPING_SECONDS, ease: "none", onUpdate: showLetters })
      .to(promptPill.querySelector("kbd"), { keyframes: [{ scale: 0.8, duration: 0.1 }, { scale: 1, duration: 0.35, ease: "back.out(3)" }] });
  }

  function popCard(agentCard) {
    return gsap.timeline()
      .to(agentCard, { keyframes: [{ scale: 1.07, duration: 0.14, ease: "power2.out" }, { scale: 1, duration: 0.6, ease: "elastic.out(1, 0.5)" }] }, 0)
      .fromTo(agentCard, { "--arrival-glow": 1 }, { "--arrival-glow": 0, duration: 1.2, ease: "power2.out", immediateRender: false }, 0);
  }

  function delegateAcrossAgents(hero) {
    const agentCards = [...hero.querySelectorAll(".agent-card")];
    const linkPulses = hero.querySelectorAll(".link-pulses path");
    const mascotStage = hero.querySelector(".hero-mascot");
    const dispatchDelegationEvent = (eventName) => mascotStage.dispatchEvent(new CustomEvent(eventName, { bubbles: true }));
    const delegation = gsap.timeline({ repeat: -1, repeatDelay: REST_BETWEEN_DELEGATIONS_SECONDS })
      .call(() => agentCards.forEach((agentCard) => showAgentStatus(agentCard, AGENT_STATUSES.queued)), null, 0)
      .add(typePrompt(hero.querySelector(".prompt-pill")), 0)
      .call(dispatchDelegationEvent, ["delegation-start"], TYPING_SECONDS + 0.1);
    agentCards.forEach((agentCard, order) => {
      const handoff = TYPING_SECONDS + 0.2 + order * HANDOFF_GAP_SECONDS;
      const arrival = handoff + PULSE_TRAVEL_SECONDS;
      const finish = arrival + SHORTEST_TASK_SECONDS + order * TASK_GAP_SECONDS;
      delegation
        .fromTo(linkPulses[order], { strokeDashoffset: PULSE_LENGTH }, { strokeDashoffset: -1, duration: PULSE_TRAVEL_SECONDS, ease: "power1.in" }, handoff)
        .call(showAgentStatus, [agentCard, AGENT_STATUSES.running], arrival)
        .add(popCard(agentCard), arrival)
        .call(showAgentStatus, [agentCard, AGENT_STATUSES.done], finish)
        .add(popCard(agentCard), finish);
    });
    return delegation.call(dispatchDelegationEvent, ["delegation-done"], "+=0.2");
  }

  function trailPointerWithBall() {
    const ball = document.createElement("i");
    const followAcross = gsap.quickTo(ball, "x", { duration: 0.35, ease: "power3.out" });
    const followDown = gsap.quickTo(ball, "y", { duration: 0.35, ease: "power3.out" });
    const trail = (moveEvent) => {
      const isFollowing = ball.classList.contains("is-following");
      followAcross(moveEvent.clientX, isFollowing ? undefined : moveEvent.clientX);
      followDown(moveEvent.clientY, isFollowing ? undefined : moveEvent.clientY);
      ball.classList.add("is-following");
      ball.classList.toggle("is-over-action", Boolean(moveEvent.target.closest?.("a, button, summary, label, .is-interactive")));
      ball.classList.toggle("is-on-amber", Boolean(moveEvent.target.closest?.(".button-primary")));
    };
    const rest = () => ball.classList.remove("is-following");
    ball.className = "pointer-ball";
    ball.setAttribute("aria-hidden", "true");
    document.body.append(ball);
    addEventListener("pointermove", trail);
    document.documentElement.addEventListener("pointerleave", rest);
    return () => {
      removeEventListener("pointermove", trail);
      document.documentElement.removeEventListener("pointerleave", rest);
      ball.remove();
    };
  }

  function offsetBetweenCentres(element, destination) {
    const from = element.getBoundingClientRect();
    const toward = destination.getBoundingClientRect();
    return { x: toward.left + toward.width / 2 - from.left - from.width / 2, y: toward.top + toward.height / 2 - from.top - from.height / 2 };
  }

  function openHero() {
    const hero = document.querySelector(".hero");
    const mascotStage = hero.querySelector(".hero-mascot");
    const towardMascot = (axis) => (order, agentCard) => offsetBetweenCentres(agentCard, mascotStage)[axis];
    const opening = gsap.timeline({ defaults: { ease: "expo.out" } })
      .from(".horizon", { scaleX: 0, opacity: 0, duration: 1.6 }, 0.2)
      .from(".hero-copy > *", { y: 30, opacity: 0, duration: 1.1, stagger: 0.08 }, 0.25)
      .from(".prompt-pill", { y: -18, opacity: 0, duration: 0.9 }, 0.7)
      .from(".links", { opacity: 0, duration: 1.2 }, 1)
      .from(".agent-card", { x: towardMascot("x"), y: towardMascot("y"), scale: 0.3, opacity: 0, duration: 1.1, stagger: 0.12, ease: "back.out(1.3)" }, 1);
    const scene = gsap.timeline()
      .to(".agent-card", { y: -7, duration: 2.4, ease: "sine.inOut", repeat: -1, yoyo: true, stagger: 0.5 }, opening.duration())
      .add(delegateAcrossAgents(hero), opening.duration());
    const heroWatcher = watchVisibility([hero], (watchedHero, isVisible) => scene.paused(!isVisible));
    return () => {
      heroWatcher.disconnect();
      opening.kill();
      scene.kill();
      hero.querySelector(".prompt-typed").textContent += hero.querySelector(".prompt-untyped").textContent;
      hero.querySelector(".prompt-untyped").textContent = "";
    };
  }

  function drawIllustration(illustration) {
    const dashed = illustration.querySelectorAll("[stroke-dasharray]");
    const strokes = [...illustration.querySelectorAll("path, rect, circle")].filter((shape) => !shape.closest("[stroke-dasharray]"));
    for (const shape of strokes) shape.setAttribute("pathLength", "1");
    gsap.fromTo(strokes, { strokeDasharray: 1, strokeDashoffset: 1, opacity: 0 }, {
      strokeDashoffset: 0, opacity: 1, duration: 1, stagger: 0.07, ease: "power2.inOut", clearProps: "strokeDasharray,strokeDashoffset,opacity",
    });
    if (dashed.length) gsap.from(dashed, { opacity: 0, duration: 0.7, delay: 0.5, stagger: 0.12, clearProps: "opacity" });
  }

  function revealTogether(entries, observer) {
    const arriving = entries.filter((entry) => entry.isIntersecting).map((entry) => entry.target);
    arriving.forEach((target, order) => {
      const delay = order * REVEAL_STAGGER_SECONDS;
      observer.unobserve(target);
      gsap.to(target, { y: 0, opacity: 1, duration: 0.9, delay, ease: "expo.out", clearProps: "transform,opacity" });
      for (const illustration of target.querySelectorAll(".illustration")) gsap.delayedCall(delay, drawIllustration, [illustration]);
    });
  }

  function slideInSelectedPane() {
    const selectedPane = showcase.querySelector(showcase.querySelector("#view-agents:checked") ? ".agents-pane" : ".chat-pane");
    gsap.fromTo(selectedPane, { x: 12, opacity: 0.6 }, {
      x: 0, opacity: 1, duration: 0.34, ease: "power2.out", overwrite: true, clearProps: "transform,opacity",
    });
  }

  gsap.matchMedia().add("(prefers-reduced-motion: no-preference)", () => {
    const closeHero = openHero();
    const hasMouse = matchMedia("(hover: hover) and (pointer: fine)").matches;
    const removeBall = hasMouse ? trailPointerWithBall() : () => {};
    const glimmer = lightCellsInTurn();
    const gridWatcher = watchVisibility([gridPattern], (watchedGrid, isVisible) => glimmer.paused(!isVisible));
    const revealed = document.querySelectorAll(REVEALED_SELECTOR);
    const sectionWatcher = watchVisibility(document.querySelectorAll("main > section"), (section, isVisible) => {
      section.classList.toggle("is-in-view", isVisible);
    });
    const revealWatcher = new IntersectionObserver(revealTogether, { threshold: 0.15 });
    gsap.set(revealed, { y: 34, opacity: 0 });
    for (const target of revealed) revealWatcher.observe(target);
    showcase.addEventListener("change", slideInSelectedPane);
    return () => {
      closeHero();
      removeBall();
      gridWatcher.disconnect();
      sectionWatcher.disconnect();
      revealWatcher.disconnect();
      gsap.set(revealed, { clearProps: "transform,opacity" });
      showcase.removeEventListener("change", slideInSelectedPane);
    };
  });
})();
