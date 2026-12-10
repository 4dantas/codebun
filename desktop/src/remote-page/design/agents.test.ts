import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { agentManifests } from "../../../../src/adapters/engines/manifest";
import { agentName, readAgents, registerAgentIcons } from "./agents";
import { EngineMark } from "./EngineMark";

const mark = (engine: string) => renderToStaticMarkup(createElement(EngineMark, { engine, size: 18 }));
const iconUrls = { "../../../assets/providers/openai.svg": "/assets/openai.svg", "/abs/antigravity.svg": "/assets/antigravity.svg" };

test("every shipped agent gets its name, tint and drawing from its manifest", () => {
  const connections = Object.values(agentManifests);
  readAgents(connections);
  registerAgentIcons(
    Object.fromEntries(connections.map(({ display }) => [`../assets/providers/${display.icon}`, `/assets/${display.icon}`])),
  );
  for (const { id, name, display } of connections) {
    expect(agentName(id)).toBe(name);
    const markup = mark(id);
    expect(markup).toContain(`/assets/${display.icon}`);
    if (display.preservesIconColors) expect(markup).toContain(`<img src="/assets/${display.icon}"`);
    else {
      expect(markup).toContain(`--engine-mark-light:#${display.brandColor.light.toString(16).padStart(6, "0")}`);
      expect(markup).toContain(`--engine-mark-dark:#${display.brandColor.dark.toString(16).padStart(6, "0")}`);
    }
  }
});

test("an agent the page has never seen is drawn from the snapshot alone", () => {
  readAgents([
    { id: "codex", name: "Codex", display: { description: { pt: "", en: "" }, brandColor: { light: 0x1f2328, dark: 0xd0d3d8 }, icon: "openai.svg" } },
    { id: "nova", name: "Nova", display: { description: { pt: "", en: "" }, brandColor: { light: 0x10, dark: 0x1_00_00_00 }, icon: "antigravity.svg", preservesIconColors: true } },
    { id: "overflow", name: "Overflow", display: { description: { pt: "", en: "" }, brandColor: { light: 0x1_00_00_00, dark: 0x00ff00 }, icon: "openai.svg" } },
    { id: "escaping", name: "", display: { description: { pt: "", en: "" }, brandColor: { light: 1, dark: 2 }, icon: "../secret.svg" } },
  ]);
  registerAgentIcons(iconUrls);
  expect(agentName("nova")).toBe("Nova");
  expect(agentName("escaping")).toBe("escaping");
  expect(agentName("unknown")).toBe("unknown");
  const tinted = mark("codex");
  expect(tinted).toStartWith('<svg aria-hidden="true" width="18" height="18" class="engine-mark shrink-0"');
  expect(tinted).toContain("--engine-mark-light:#1f2328");
  expect(tinted).toContain("--engine-mark-dark:#d0d3d8");
  expect(mark("overflow")).toContain("--engine-mark-dark:#00ff00");
  expect(mark("overflow")).not.toContain("--engine-mark-light");
  expect(mark("nova")).toContain('<img src="/assets/antigravity.svg" width="18" height="18"');
  for (const engine of ["escaping", "unknown"]) {
    expect(mark(engine)).toStartWith("<svg");
    expect(mark(engine)).not.toContain("engine-mark");
  }
});
