(() => {
  const GLYPH_RAMP = " .:;+*x%#@";
  const GLYPH_TINT_STOPS = [[128, 38, 15], [255, 107, 26], [255, 181, 38], [255, 237, 199]];
  const GLYPH_FONT = 'ui-monospace, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace';
  const GLYPH_FONT_SCALE = 0.86;
  const CELL_WIDTH = 8.4;
  const CELL_HEIGHT = 14;
  const CELLS_PER_FORM = 34;
  const MAX_PIXEL_RATIO = 2;
  const SECONDS_PER_FRAME = 1 / 20;
  const STILL_FRAME_SECONDS = 12;
  const ARRIVAL_SECONDS = 2.6;
  const FADE_START = -0.2;
  const FULL_STRENGTH_FROM = 0.5;
  const FAINTEST_VISIBLE_STRENGTH = 0.02;
  const COPY_CLEARING_FLOOR = 0.15;
  const FIELD_INTENSITY = 0.88;
  const GRIT = 0.12;
  const COPY_CLEARING_FADE_CELLS = 10;
  const RIPPLE_SECONDS = 2.4;
  const RIPPLE_STRENGTH = 0.5;
  const RIPPLE_WIDTH_CELLS = 3;
  const POINTER_GLOW = 1.3;
  const POINTER_REACH_CELLS = 9;

  const smoothStep = (from, to, position) => {
    const progress = Math.min(Math.max((position - from) / (to - from), 0), 1);
    return progress * progress * (3 - 2 * progress);
  };

  function scatter(column, row) {
    const mixed = Math.imul(Math.imul(column, 374761393) + Math.imul(row, 668265263) ^ 1540483477, 1274126177);
    return ((mixed ^ mixed >>> 15) >>> 0) / 4294967296;
  }

  function cloud(across, down) {
    const column = Math.floor(across);
    const row = Math.floor(down);
    const blendAcross = smoothStep(0, 1, across - column);
    const blendDown = smoothStep(0, 1, down - row);
    const upper = scatter(column, row) + (scatter(column + 1, row) - scatter(column, row)) * blendAcross;
    const lower = scatter(column, row + 1) + (scatter(column + 1, row + 1) - scatter(column, row + 1)) * blendAcross;
    return upper + (lower - upper) * blendDown;
  }

  function waveAt(across, down, seconds) {
    const rolledAcross = across * 0.914 + down * 0.407;
    const rolledDown = down * 0.914 - across * 0.407;
    const drift = cloud(rolledAcross * 1.4 + seconds * 0.06, rolledDown * 1.4);
    const bands = 0.5 + 0.5 * Math.sin(rolledDown * 7 + drift * 5 - seconds * 0.45);
    const breakup = cloud(rolledAcross * 3.3, rolledDown * 3.3 + seconds * 0.14);
    return bands * (0.42 + 0.62 * breakup);
  }

  function tintForGlyph(glyphOrder) {
    const position = glyphOrder / (GLYPH_RAMP.length - 1) * (GLYPH_TINT_STOPS.length - 1);
    const from = GLYPH_TINT_STOPS[Math.floor(position)];
    const toward = GLYPH_TINT_STOPS[Math.min(Math.ceil(position), GLYPH_TINT_STOPS.length - 1)];
    const channels = from.map((channel, order) => Math.round(channel + (toward[order] - channel) * (position % 1)));
    return "rgb(" + channels.join(",") + ")";
  }

  function drawGlyphAtlas(cellWidth, cellHeight) {
    const atlas = document.createElement("canvas");
    atlas.width = cellWidth * GLYPH_RAMP.length;
    atlas.height = cellHeight;
    const pen = atlas.getContext("2d");
    pen.font = Math.round(cellHeight * GLYPH_FONT_SCALE) + "px " + GLYPH_FONT;
    pen.textAlign = "center";
    pen.textBaseline = "middle";
    [...GLYPH_RAMP].forEach((glyph, glyphOrder) => {
      pen.fillStyle = tintForGlyph(glyphOrder);
      pen.fillText(glyph, (glyphOrder + 0.5) * cellWidth, cellHeight / 2);
    });
    return atlas;
  }

  function measureCentreWithin(element, ancestor) {
    let left = element.offsetWidth / 2;
    let top = element.offsetHeight / 2;
    for (let enclosing = element; enclosing && enclosing !== ancestor; enclosing = enclosing.offsetParent) {
      left += enclosing.offsetLeft;
      top += enclosing.offsetTop;
    }
    return { left, top, halfWidth: element.offsetWidth / 2, halfHeight: element.offsetHeight / 2 };
  }

  function strengthTowardMascot(copy, mascot) {
    const acrossToMascot = mascot.left - copy.left;
    const downToMascot = mascot.top - copy.top;
    const spanSquared = acrossToMascot * acrossToMascot + downToMascot * downToMascot;
    return (left, top) => {
      const towardMascot = ((left - copy.left) * acrossToMascot + (top - copy.top) * downToMascot) / spanSquared;
      const pastCopy = Math.hypot(Math.max(Math.abs(left - copy.left) - copy.halfWidth, 0), Math.max(Math.abs(top - copy.top) - copy.halfHeight, 0));
      const clearing = COPY_CLEARING_FLOOR + (1 - COPY_CLEARING_FLOOR) * smoothStep(0, COPY_CLEARING_FADE_CELLS * CELL_HEIGHT, pastCopy);
      return smoothStep(FADE_START, FULL_STRENGTH_FROM, towardMascot) * clearing;
    };
  }

  function layOutCells(canvas, hero, cellSize) {
    const columns = Math.ceil(canvas.clientWidth / cellSize.width);
    const rows = Math.ceil(canvas.clientHeight / cellSize.height);
    const mascot = measureCentreWithin(hero.querySelector(".hero-mascot"), hero);
    const strengthAt = strengthTowardMascot(measureCentreWithin(hero.querySelector(".hero-copy"), hero), mascot);
    const cells = { columns, rows, cellSize, strengths: new Float32Array(columns * rows), cellsFromMascot: new Float32Array(columns * rows), shownGlyphs: new Uint8Array(columns * rows) };
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const left = (column + 0.5) * cellSize.width;
        const top = (row + 0.5) * cellSize.height;
        cells.strengths[row * columns + column] = strengthAt(left, top) * FIELD_INTENSITY * (1 - GRIT * scatter(column, row));
        cells.cellsFromMascot[row * columns + column] = Math.hypot(left - mascot.left, top - mascot.top) / CELL_HEIGHT;
      }
    }
    return cells;
  }

  function createFieldPainter(canvas, hero) {
    const context = canvas.getContext("2d");
    let cells;
    let atlas;
    let cellWidth;
    let cellHeight;

    const fitToHero = () => {
      const pixelRatio = Math.min(devicePixelRatio, MAX_PIXEL_RATIO);
      cellWidth = Math.round(CELL_WIDTH * pixelRatio);
      cellHeight = Math.round(CELL_HEIGHT * pixelRatio);
      canvas.width = Math.round(canvas.clientWidth * pixelRatio);
      canvas.height = Math.round(canvas.clientHeight * pixelRatio);
      atlas = drawGlyphAtlas(cellWidth, cellHeight);
      cells = layOutCells(canvas, hero, { width: cellWidth / pixelRatio, height: cellHeight / pixelRatio });
    };
    const showGlyph = (cell, glyph) => {
      if (cells.shownGlyphs[cell] === glyph) return;
      const left = cell % cells.columns * cellWidth;
      const top = Math.floor(cell / cells.columns) * cellHeight;
      cells.shownGlyphs[cell] = glyph;
      context.clearRect(left, top, cellWidth, cellHeight);
      if (glyph) context.drawImage(atlas, glyph * cellWidth, 0, cellWidth, cellHeight, left, top, cellWidth, cellHeight);
    };
    const paintField = (field) => {
      for (let cell = 0; cell < cells.strengths.length; cell++) {
        const strength = cells.strengths[cell] * field.presence;
        showGlyph(cell, strength < FAINTEST_VISIBLE_STRENGTH ? 0 : glyphAt(cells, cell, strength, field));
      }
    };
    return { fitToHero, paintField };
  }

  function glyphAt(cells, cell, strength, field) {
    const column = cell % cells.columns;
    const row = Math.floor(cell / cells.columns);
    const wave = waveAt(column * cells.cellSize.width / (CELL_HEIGHT * CELLS_PER_FORM), row * cells.cellSize.height / (CELL_HEIGHT * CELLS_PER_FORM), field.seconds);
    const fromRipple = (cells.cellsFromMascot[cell] - field.rippleCells) / RIPPLE_WIDTH_CELLS;
    const fromPointer = Math.hypot((column + 0.5) * cells.cellSize.width - field.pointerX, (row + 0.5) * cells.cellSize.height - field.pointerY) / (CELL_HEIGHT * POINTER_REACH_CELLS);
    const lit = (wave + field.rippleStrength * Math.exp(-fromRipple * fromRipple)) * (1 + field.pointerGlow * Math.exp(-fromPointer * fromPointer));
    return Math.min(Math.floor(lit * strength * GLYPH_RAMP.length), GLYPH_RAMP.length - 1);
  }

  function glowUnderPointer(hero, canvas, field) {
    const followAcross = gsap.quickTo(field, "pointerX", { duration: 0.5, ease: "power3.out" });
    const followDown = gsap.quickTo(field, "pointerY", { duration: 0.5, ease: "power3.out" });
    const fadeGlow = (pointerGlow, duration) => gsap.to(field, { pointerGlow, duration, overwrite: "auto" });
    let isGlowing = false;
    hero.addEventListener("pointermove", (moveEvent) => {
      const bounds = canvas.getBoundingClientRect();
      const across = moveEvent.clientX - bounds.left;
      const down = moveEvent.clientY - bounds.top;
      followAcross(across, isGlowing ? undefined : across);
      followDown(down, isGlowing ? undefined : down);
      if (!isGlowing) fadeGlow(POINTER_GLOW, 0.5);
      isGlowing = true;
    });
    hero.addEventListener("pointerleave", () => {
      fadeGlow(0, 0.9);
      isGlowing = false;
    });
  }

  function animateField(hero, canvas, field, paintField) {
    let lastPaintSeconds = 0;
    const paintFrame = (seconds) => {
      if (seconds - lastPaintSeconds < SECONDS_PER_FRAME) return;
      lastPaintSeconds = seconds;
      field.seconds = seconds;
      paintField(field);
    };
    const sendRipple = () => {
      const farthestCells = Math.hypot(canvas.clientWidth, canvas.clientHeight) / CELL_HEIGHT;
      gsap.fromTo(field, { rippleCells: 0, rippleStrength: RIPPLE_STRENGTH }, {
        rippleCells: farthestCells, rippleStrength: 0, duration: RIPPLE_SECONDS, ease: "power1.out", overwrite: "auto",
      });
    };
    gsap.from(field, { presence: 0, duration: ARRIVAL_SECONDS, ease: "power2.out" });
    new IntersectionObserver((entries) => {
      gsap.ticker[entries.at(-1).isIntersecting ? "add" : "remove"](paintFrame);
    }).observe(hero);
    hero.addEventListener("delegation-start", sendRipple);
    hero.addEventListener("mascot-flare", sendRipple);
    if (matchMedia("(hover: hover)").matches) glowUnderPointer(hero, canvas, field);
  }

  function mountAsciiField(canvas) {
    const hero = canvas.closest(".hero");
    const { fitToHero, paintField } = createFieldPainter(canvas, hero);
    const field = { seconds: STILL_FRAME_SECONDS, presence: 1, pointerX: 0, pointerY: 0, pointerGlow: 0, rippleCells: 0, rippleStrength: 0 };
    const heroSizes = new ResizeObserver(() => {
      fitToHero();
      paintField(field);
    });
    for (const measured of [canvas, hero.querySelector(".hero-copy"), hero.querySelector(".hero-mascot")]) heroSizes.observe(measured);
    const allowsMotion = window.gsap && matchMedia("(prefers-reduced-motion: no-preference)").matches;
    if (allowsMotion) animateField(hero, canvas, field, paintField);
  }

  for (const canvas of document.querySelectorAll(".ascii-field")) mountAsciiField(canvas);
})();
