(() => {
  const HANDOFF_SECONDS = 0.7;
  const REST_SECONDS = 2.4;
  const WORK_SECONDS = 1.8;
  const COPIED_SECONDS = 1.6;
  const MARQUEE_COPIES = 2;
  const SCROLL_BEFORE_NAVBAR_FILLS = 24;
  const PULSE_LENGTH = 0.14;
  const allowsMotion = window.gsap && matchMedia("(prefers-reduced-motion: no-preference)").matches;
  const scene = document.querySelector(".hero-scene");
  const links = scene.querySelector(".links");
  const cards = [...scene.querySelectorAll(".agent-card")];
  const mascot = scene.querySelector(".hero-mascot");

  function fillMarquees() {
    for (const marquee of document.querySelectorAll(".marquee")) {
      const track = marquee.firstElementChild;
      for (let copies = 0; copies < MARQUEE_COPIES; copies++) {
        const twin = track.cloneNode(true);
        twin.setAttribute("aria-hidden", "true");
        marquee.append(twin);
      }
    }
  }

  function fillNavbarOnScroll() {
    const navbar = document.querySelector(".navbar");
    const markScroll = () => navbar.classList.toggle("is-scrolled", scrollY > SCROLL_BEFORE_NAVBAR_FILLS);
    addEventListener("scroll", markScroll, { passive: true });
    markScroll();
  }

  function pathToCard(card, sceneWidth, sceneHeight) {
    const isLeft = card.offsetLeft < sceneWidth / 2;
    const endX = isLeft ? card.offsetLeft + card.offsetWidth : card.offsetLeft;
    const endY = card.offsetTop + card.offsetHeight / 2;
    const startX = sceneWidth / 2 + (isLeft ? -1 : 1) * mascot.offsetWidth * 0.3;
    const startY = sceneHeight * 0.6;
    const bendX = (startX + endX) / 2;
    return `M${startX} ${startY}C${bendX} ${startY} ${bendX} ${endY} ${endX} ${endY}`;
  }

  function drawLinks() {
    const { offsetWidth, offsetHeight } = scene;
    const paths = cards.map((card) => pathToCard(card, offsetWidth, offsetHeight));
    links.setAttribute("viewBox", `0 0 ${offsetWidth} ${offsetHeight}`);
    [...links.children].forEach((link, order) => link.setAttribute("d", paths[order % paths.length]));
  }

  function createLinks() {
    const wires = cards.map(() => "<path/>").join("");
    const pulses = cards.map(() => '<path class="pulse" pathLength="1"/>').join("");
    links.innerHTML = wires + pulses;
    drawLinks();
    new ResizeObserver(drawLinks).observe(scene);
  }

  function selectTab(tabs, selectedTab) {
    for (const tab of tabs) {
      tab.setAttribute("aria-selected", String(tab === selectedTab));
      tab.tabIndex = tab === selectedTab ? 0 : -1;
    }
    const tabList = selectedTab.parentElement;
    tabList.scrollTo({ left: selectedTab.offsetLeft - (tabList.clientWidth - selectedTab.offsetWidth) / 2, behavior: allowsMotion ? "smooth" : "auto" });
  }

  async function showScreenOf(tab) {
    const screen = document.querySelector("#screen img");
    const nextScreen = Object.assign(new Image(), { src: tab.dataset.image });
    await nextScreen.decode().catch(() => {});
    if (tab.getAttribute("aria-selected") !== "true") return;
    screen.src = tab.dataset.image;
    screen.alt = tab.dataset.alt;
    if (allowsMotion) gsap.fromTo(screen, { opacity: 0.25, scale: 1.015 }, { opacity: 1, scale: 1, duration: 0.45, ease: "power2.out", overwrite: true });
  }

  function enableTabs() {
    const tabs = [...document.querySelectorAll("[role=tab]")];
    const openTab = (tab) => {
      selectTab(tabs, tab);
      showScreenOf(tab);
    };
    tabs.forEach((tab, order) => {
      tab.addEventListener("click", () => openTab(tab));
      tab.addEventListener("keydown", ({ key }) => {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[key];
        if (!step) return;
        const nextTab = tabs[(order + step + tabs.length) % tabs.length];
        nextTab.focus();
        openTab(nextTab);
      });
    });
  }

  function enableCopyButton() {
    const copyButton = document.querySelector(".snippet button");
    const restingLabel = copyButton.getAttribute("aria-label");
    const markCopied = (isCopied) => {
      copyButton.classList.toggle("is-copied", isCopied);
      copyButton.setAttribute("aria-label", isCopied ? "Copied" : restingLabel);
    };
    copyButton.addEventListener("click", async () => {
      const command = copyButton.previousElementSibling.textContent.replace(/^\$ /, "");
      const wasCopied = await navigator.clipboard?.writeText(command).then(() => true, () => false);
      if (!wasCopied) return;
      markCopied(true);
      setTimeout(markCopied, COPIED_SECONDS * 1000, false);
    });
  }

  function formatElapsed(seconds) {
    const minutes = Math.floor(seconds / 60);
    return minutes ? `${minutes}min ${Math.floor(seconds % 60)}s` : `${Math.floor(seconds)}s`;
  }

  function setStatus(card, state, elapsedSeconds = 0) {
    const status = card.querySelector(".status");
    status.dataset.state = state;
    status.textContent = state === "queued" ? "queued" : formatElapsed(elapsedSeconds);
  }

  function showFinalStatuses() {
    for (const card of cards) setStatus(card, "done", card.querySelector(".status").dataset.elapsed);
  }

  const lightUp = (card) => gsap.fromTo(card, { "--lit": 1 }, { "--lit": 0, duration: 1.3, ease: "power2.out" });
  const announce = (name) => mascot.dispatchEvent(new CustomEvent(name, { bubbles: true }));

  function addDelegation(timeline, card, order) {
    const start = HANDOFF_SECONDS + order * 0.28;
    const arrival = start + HANDOFF_SECONDS;
    const workSeconds = WORK_SECONDS + order * 0.8;
    const clock = { elapsed: 0 };
    timeline
      .fromTo(links.querySelectorAll(".pulse")[order], { strokeDashoffset: PULSE_LENGTH }, { strokeDashoffset: -1, duration: HANDOFF_SECONDS, ease: "power1.in" }, start)
      .call(lightUp, [card], arrival)
      .fromTo(clock, { elapsed: 0 }, {
        elapsed: Number(card.querySelector(".status").dataset.elapsed),
        duration: workSeconds,
        ease: "none",
        onUpdate: () => setStatus(card, "running", clock.elapsed),
        onComplete: () => setStatus(card, "done", clock.elapsed),
      }, arrival)
      .call(lightUp, [card], arrival + workSeconds);
  }

  function playDelegation() {
    const timeline = gsap.timeline({ repeat: -1, repeatDelay: REST_SECONDS, delay: 1.6 })
      .call(() => cards.forEach((card) => setStatus(card, "queued")))
      .call(announce, ["delegation-start"], 0.5);
    cards.forEach((card, order) => addDelegation(timeline, card, order));
    timeline.call(announce, ["delegation-done"], "+=0.2");
    new IntersectionObserver(([entry]) => timeline.paused(!entry.isIntersecting)).observe(scene);
  }

  function playHeroEntrance() {
    gsap.timeline({ defaults: { ease: "expo.out", duration: 1.1 } })
      .from(".hero-copy > *", { y: 28, opacity: 0, stagger: 0.09 }, 0.1)
      .from(cards, { y: 20, opacity: 0, stagger: 0.08 }, 0.6)
      .from(".hero-window", { y: 70, opacity: 0, duration: 1.3 }, 0.45);
  }

  function revealSectionsOnScroll() {
    const entrances = new IntersectionObserver((entries) => {
      entries.filter((entry) => entry.isIntersecting).forEach(({ target }, order) => {
        entrances.unobserve(target);
        gsap.to(target, { y: 0, opacity: 1, duration: 0.9, delay: order * 0.08, ease: "expo.out", clearProps: "transform,opacity" });
      });
    }, { threshold: 0.12 });
    for (const target of document.querySelectorAll(".head, .live-card, .stage, .tile, .extras li, .steps li, .questions > *, .closing")) {
      gsap.set(target, { y: 30, opacity: 0 });
      entrances.observe(target);
    }
  }

  fillMarquees();
  fillNavbarOnScroll();
  createLinks();
  enableTabs();
  enableCopyButton();
  if (!allowsMotion) return showFinalStatuses();
  playHeroEntrance();
  playDelegation();
  revealSectionsOnScroll();
})();
