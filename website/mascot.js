(() => {
  const HEADER_BYTES = 8;
  const VERTEX_BYTES = 16;
  const MAX_PIXEL_RATIO = 2;
  const REST_PITCH = 0.14;
  const FULL_TURN = Math.PI * 2;
  const TAP_DISTANCE = 5;
  const RADIANS_PER_DRAGGED_PIXEL = 0.012;
  const FLICK_CARRY = 14;
  const FLICK_WINDOW_MS = 80;
  const FARTHEST_LOOK_YAW = 0.38;
  const FARTHEST_LOOK_PITCH = 0.16;
  const LOOK_RESPONSE_SECONDS = 0.23;
  const POSTER_TURN_FRAMES = 11;
  const FLAMES_PER_TAP = 9;
  const FLAME_SPREAD_PERCENT = 30;
  const FLAME_CROWN_PERCENT = 15;
  const FLAME_SHORTEST_RISE = 80;
  const FLAME_TALLEST_RISE = 150;
  const INTERACTION_HINT = "Drag to spin, click to fire up";

  const vertexShaderSource = `
    attribute vec3 position;
    attribute vec2 coordinate;
    attribute vec3 normal;
    uniform mat3 orientation;
    uniform vec2 lens;
    uniform float squash;
    varying vec2 skinCoordinate;
    varying vec3 surfaceNormal;
    const float cameraDistance = 4.2;
    const float groundHeight = 0.66;
    void main() {
      float spread = inversesqrt(squash);
      vec3 shaped = vec3(position.x * spread, (position.y + groundHeight) * squash - groundHeight, position.z * spread);
      vec3 placed = orientation * shaped;
      float depth = cameraDistance - placed.z;
      surfaceNormal = orientation * normal;
      skinCoordinate = coordinate;
      gl_Position = vec4(placed.xy * lens, -placed.z * depth * 0.5, depth);
    }`;

  const fragmentShaderSource = `
    precision mediump float;
    uniform sampler2D skin;
    varying vec2 skinCoordinate;
    varying vec3 surfaceNormal;
    const vec3 amberRim = vec3(1.0, 0.71, 0.15);
    const vec3 rubyRim = vec3(0.9, 0.14, 0.31);
    void main() {
      vec3 facing = normalize(surfaceNormal);
      float topLight = 0.8 + 0.24 * max(facing.y * 0.7 + facing.z * 0.4, 0.0);
      float edge = pow(1.0 - clamp(facing.z, 0.0, 1.0), 3.0);
      vec3 rim = mix(rubyRim, amberRim, smoothstep(-0.7, 0.5, facing.x + facing.y));
      gl_FragColor = vec4(texture2D(skin, skinCoordinate).rgb * topLight + rim * edge * 0.5, 1.0);
    }`;

  let mascotPartsRequest;

  function requestMascotParts() {
    mascotPartsRequest ??= Promise.all([
      readMascotMesh(),
      decodeImage("/assets/mascot-skin.webp"),
    ]);
    return mascotPartsRequest;
  }

  async function readMascotMesh() {
    const isPacked = typeof PACKED_MASCOT_MESH !== "undefined";
    const response = await fetch(isPacked ? PACKED_MASCOT_MESH : "/assets/mascot.mesh");
    if (!response.ok) throw new Error("mascot mesh unavailable");
    if (!isPacked) return response.arrayBuffer();
    const mesh = response.body.pipeThrough(new DecompressionStream("gzip"));
    return new Response(mesh).arrayBuffer();
  }

  async function decodeImage(source) {
    const image = new Image();
    image.src = source;
    await image.decode();
    return image;
  }

  function compileProgram(gl) {
    const program = gl.createProgram();
    const stages = [[gl.VERTEX_SHADER, vertexShaderSource], [gl.FRAGMENT_SHADER, fragmentShaderSource]];
    for (const [stage, source] of stages) {
      const shader = gl.createShader(stage);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    return program;
  }

  function uploadMesh(gl, program, meshBytes) {
    const [vertexCount, indexCount] = new Uint32Array(meshBytes, 0, 2);
    const vertexBytes = vertexCount * VERTEX_BYTES;
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(meshBytes, HEADER_BYTES, vertexBytes), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(meshBytes, HEADER_BYTES + vertexBytes, indexCount), gl.STATIC_DRAW);
    const attributes = [["position", 3, gl.SHORT, 0], ["coordinate", 2, gl.UNSIGNED_SHORT, 8], ["normal", 3, gl.BYTE, 12]];
    for (const [name, size, type, offset] of attributes) {
      const location = gl.getAttribLocation(program, name);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, type, true, VERTEX_BYTES, offset);
    }
    return indexCount;
  }

  function uploadSkin(gl, skinImage) {
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, skinImage);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  }

  function orientationMatrix(yaw, pitch) {
    const yawSine = Math.sin(yaw);
    const yawCosine = Math.cos(yaw);
    const pitchSine = Math.sin(pitch);
    const pitchCosine = Math.cos(pitch);
    return [
      yawCosine, pitchSine * yawSine, -pitchCosine * yawSine,
      0, pitchCosine, pitchSine,
      yawSine, -pitchSine * yawCosine, pitchCosine * yawCosine,
    ];
  }

  function createMascotPainter(canvas, gl, [meshBytes, skinImage]) {
    const program = compileProgram(gl);
    const indexCount = uploadMesh(gl, program, meshBytes);
    uploadSkin(gl, skinImage);
    gl.enable(gl.DEPTH_TEST);
    const orientation = gl.getUniformLocation(program, "orientation");
    const lens = gl.getUniformLocation(program, "lens");
    const squash = gl.getUniformLocation(program, "squash");
    const focalLength = Number(canvas.dataset.focalLength);

    return (pose) => {
      const pixelRatio = Math.min(devicePixelRatio, MAX_PIXEL_RATIO);
      const width = Math.round(canvas.clientWidth * pixelRatio);
      const height = Math.round(canvas.clientHeight * pixelRatio);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        gl.viewport(0, 0, width, height);
      }
      gl.uniformMatrix3fv(orientation, false, orientationMatrix(pose.yaw, pose.pitch));
      gl.uniform2f(lens, focalLength * height / width, focalLength);
      gl.uniform1f(squash, pose.squash);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_SHORT, 0);
    };
  }

  function releaseFlames(stage) {
    for (let count = 0; count < FLAMES_PER_TAP; count++) {
      const flame = document.createElement("i");
      const sideways = gsap.utils.random(-1, 1);
      const burnSeconds = gsap.utils.random(0.9, 1.5);
      const delay = gsap.utils.random(0, 0.3);
      flame.className = "flame";
      stage.append(flame);
      gsap.set(flame, {
        left: 50 + sideways * FLAME_SPREAD_PERCENT + "%", top: FLAME_CROWN_PERCENT + sideways * sideways * FLAME_SPREAD_PERCENT + "%",
        xPercent: -50, yPercent: -50, scale: 0.3, opacity: 0, rotation: sideways * 16, width: gsap.utils.random(22, 40),
      });
      gsap.to(flame, {
        x: sideways * 26 + gsap.utils.random(-14, 14), y: -gsap.utils.random(FLAME_SHORTEST_RISE, FLAME_TALLEST_RISE),
        duration: burnSeconds, delay, ease: "power1.out", onComplete: () => flame.remove(),
      });
      gsap.to(flame, {
        delay,
        keyframes: [
          { opacity: 0.9, scale: 1, duration: burnSeconds * 0.25 },
          { opacity: 0, scale: 0.4, duration: burnSeconds * 0.75 },
        ],
      });
    }
  }

  function turnWithDrag(canvas, motion, reactToTap) {
    return (pressEvent) => {
      if (!pressEvent.isPrimary) return;
      const drag = new AbortController();
      let previousX = pressEvent.clientX;
      let lastStep = 0;
      let lastStepTime = pressEvent.timeStamp;
      let travelled = 0;
      canvas.setPointerCapture(pressEvent.pointerId);
      gsap.killTweensOf(motion, "spinYaw");

      const turnMascot = (moveEvent) => {
        lastStep = moveEvent.clientX - previousX;
        lastStepTime = moveEvent.timeStamp;
        previousX = moveEvent.clientX;
        travelled += Math.abs(lastStep);
        motion.spinYaw += lastStep * RADIANS_PER_DRAGGED_PIXEL;
      };
      const releaseMascot = (releaseEvent) => {
        drag.abort();
        const wasReleased = releaseEvent.type === "pointerup";
        if (wasReleased && travelled < TAP_DISTANCE) reactToTap();
        const wasFlicked = wasReleased && releaseEvent.timeStamp - lastStepTime < FLICK_WINDOW_MS;
        const carriedYaw = motion.spinYaw + (wasFlicked ? lastStep * RADIANS_PER_DRAGGED_PIXEL * FLICK_CARRY : 0);
        gsap.to(motion, { spinYaw: Math.round(carriedYaw / FULL_TURN) * FULL_TURN, duration: 1.8, ease: "elastic.out(1, 0.7)" });
      };
      canvas.addEventListener("pointermove", turnMascot, { signal: drag.signal });
      canvas.addEventListener("pointerup", releaseMascot, { signal: drag.signal });
      canvas.addEventListener("pointercancel", releaseMascot, { signal: drag.signal });
    };
  }

  function swayWhileIdle(stage, motion) {
    return gsap.timeline({ paused: true })
      .to(motion, { swayYaw: 0.1, duration: 3.4, ease: "sine.inOut", repeat: -1, yoyo: true }, 0)
      .to(stage, { y: -12, duration: 2.6, ease: "sine.inOut", repeat: -1, yoyo: true }, 0);
  }

  function followPointer(stage, turnToward) {
    const clampToUnit = gsap.utils.clamp(-1, 1);
    let latestPointer;
    let pendingFrame;
    function turnToLatestPointer() {
      pendingFrame = undefined;
      const bounds = stage.getBoundingClientRect();
      if (bounds.bottom <= 0 || bounds.top >= innerHeight) return;
      const across = (latestPointer.clientX - bounds.left) / bounds.width - 0.5;
      const down = (latestPointer.clientY - bounds.top) / bounds.height - 0.5;
      turnToward(clampToUnit(across * 2), clampToUnit(down * 2));
    }
    function updatePointer(moveEvent) {
      if (moveEvent.pointerType === "touch" || moveEvent.buttons) return;
      latestPointer = moveEvent;
      pendingFrame ??= requestAnimationFrame(turnToLatestPointer);
    }
    function faceForward() {
      cancelAnimationFrame(pendingFrame);
      pendingFrame = undefined;
      turnToward(0, 0);
    }
    new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        addEventListener("pointermove", updatePointer, { passive: true });
        document.documentElement.addEventListener("pointerleave", faceForward);
      } else {
        removeEventListener("pointermove", updatePointer);
        document.documentElement.removeEventListener("pointerleave", faceForward);
        faceForward();
      }
    }).observe(stage);
  }

  function lookTowardPointer(stage, motion) {
    const response = { duration: LOOK_RESPONSE_SECONDS, ease: "power2.out" };
    const turnYaw = gsap.quickTo(motion, "lookYaw", response);
    const turnPitch = gsap.quickTo(motion, "lookPitch", response);
    followPointer(stage, (across, down) => {
      turnYaw(across * FARTHEST_LOOK_YAW);
      turnPitch(down * FARTHEST_LOOK_PITCH);
    });
  }

  function turnPosterTowardPointer(stage) {
    const facingFront = (POSTER_TURN_FRAMES - 1) / 2;
    const turning = { frame: facingFront };
    const showFrame = () => stage.style.setProperty("--poster-frame", Math.round(turning.frame));
    const turnTo = gsap.quickTo(turning, "frame", { duration: LOOK_RESPONSE_SECONDS, ease: "power2.out", onUpdate: showFrame });
    stage.style.setProperty("--poster-frames", POSTER_TURN_FRAMES);
    stage.classList.add("is-turning-poster");
    showFrame();
    followPointer(stage, (across) => turnTo((across + 1) * facingFront));
  }

  function flareAcrossHero(stage) {
    releaseFlames(stage);
    stage.dispatchEvent(new CustomEvent("mascot-flare", { bubbles: true }));
  }

  function celebrateDelegation(stage, canvas, motion, bounce) {
    const spinOnce = () => {
      if (canvas.matches(":active")) return;
      const nextFullTurn = (Math.round(motion.spinYaw / FULL_TURN) + 1) * FULL_TURN;
      gsap.to(motion, { spinYaw: nextFullTurn, duration: 1.3, ease: "back.inOut(1.2)", overwrite: "auto" });
    };
    stage.addEventListener("delegation-start", bounce);
    stage.addEventListener("delegation-done", spinOnce);
  }

  function animateMascot(stage, canvas, paintPose, motion) {
    const restYaw = Number(canvas.dataset.restYaw);
    const paintMotion = () => paintPose({
      yaw: restYaw + motion.entranceYaw + motion.swayYaw + motion.lookYaw + motion.spinYaw,
      pitch: REST_PITCH + motion.lookPitch,
      squash: motion.squash,
    });
    const bounce = () => gsap.fromTo(motion, { squash: 0.76 }, { squash: 1, duration: 1, ease: "elastic.out(1.1, 0.32)", overwrite: "auto" });
    const flareUp = () => {
      bounce();
      flareAcrossHero(stage);
    };
    const idle = swayWhileIdle(stage, motion);
    const enterStage = () => {
      stage.classList.add("is-rendered");
      gsap.to(motion, { entranceYaw: 0, duration: 2, ease: "expo.out" });
      gsap.to(motion, { squash: 1, duration: 1.5, ease: "elastic.out(1, 0.4)" });
      gsap.from(stage, { opacity: 0, scale: 0.7, duration: 1.1, ease: "expo.out" });
    };

    let isOnScreen = false;
    new IntersectionObserver((entries) => {
      isOnScreen = entries.at(-1).isIntersecting;
      idle.paused(!isOnScreen);
      gsap.ticker[isOnScreen ? "add" : "remove"](paintMotion);
      if (isOnScreen && !stage.classList.contains("is-rendered")) enterStage();
    }).observe(stage);
    canvas.addEventListener("pointerdown", turnWithDrag(canvas, motion, flareUp));
    celebrateDelegation(stage, canvas, motion, bounce);
    stage.classList.add("is-interactive");
    stage.title = INTERACTION_HINT;
    if (matchMedia("(hover: hover)").matches) lookTowardPointer(stage, motion);
  }

  function showMascotAtRest(stage, canvas, paintPose) {
    const paintAtRest = () => paintPose({ yaw: Number(canvas.dataset.restYaw), pitch: REST_PITCH, squash: 1 });
    new ResizeObserver(paintAtRest).observe(canvas);
    stage.classList.add("is-rendered");
  }

  function waitForTouch(stage, canvas, motion) {
    const turn = turnWithDrag(canvas, motion, () => flareAcrossHero(stage));
    return new Promise((resolve) => {
      canvas.addEventListener("pointerdown", (press) => {
        turn(press);
        resolve();
      }, { once: true });
    });
  }

  async function mountMascot(stage) {
    const canvas = stage.querySelector("canvas");
    const motion = { entranceYaw: -FULL_TURN * 0.6, swayYaw: -0.1, lookYaw: 0, lookPitch: 0, spinYaw: 0, squash: 0.6 };
    if (window.gsap && matchMedia("(pointer: coarse)").matches) await waitForTouch(stage, canvas, motion);
    const gl = canvas.getContext("webgl", { alpha: true, antialias: true });
    if (!gl) return showPoster(stage);
    const paintPose = createMascotPainter(canvas, gl, await requestMascotParts());
    canvas.addEventListener("webglcontextlost", () => stage.classList.remove("is-rendered"));
    const allowsMotion = window.gsap && matchMedia("(prefers-reduced-motion: no-preference)").matches;
    if (allowsMotion) animateMascot(stage, canvas, paintPose, motion);
    else showMascotAtRest(stage, canvas, paintPose);
  }

  function animatePoster(stage) {
    const bounce = () => gsap.fromTo(stage, { scaleX: 1.07, scaleY: 0.86 }, { scaleX: 1, scaleY: 1, duration: 1, ease: "elastic.out(1.1, 0.32)", overwrite: "auto" });
    const wobble = () => gsap.fromTo(stage, { rotation: -8 }, { rotation: 0, duration: 1.3, ease: "elastic.out(1.2, 0.3)", overwrite: "auto" });
    gsap.set(stage, { transformOrigin: "50% 85%" });
    gsap.to(stage, { y: -12, duration: 2.6, ease: "sine.inOut", repeat: -1, yoyo: true });
    stage.addEventListener("delegation-start", bounce);
    stage.addEventListener("delegation-done", wobble);
    stage.addEventListener("click", () => {
      bounce();
      flareAcrossHero(stage);
    });
    if (matchMedia("(hover: hover)").matches) turnPosterTowardPointer(stage);
  }

  function showPoster(stage) {
    if (window.gsap && matchMedia("(prefers-reduced-motion: no-preference)").matches) animatePoster(stage);
  }

  const nearbyStages = new IntersectionObserver((entries) => {
    for (const { target: stage, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      nearbyStages.unobserve(stage);
      mountMascot(stage).catch(() => showPoster(stage));
    }
  });
  for (const stage of document.querySelectorAll(".mascot-stage")) {
    if (matchMedia("(prefers-reduced-motion: no-preference)").matches) nearbyStages.observe(stage);
  }
})();
