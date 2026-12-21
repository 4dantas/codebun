import { join } from "node:path";
import type { Feature } from "../website/src/features";
import { features } from "../website/src/locales/en/features";
import { site } from "../website/src/locales/en/site";
import {
  desktopBuilds,
  installCommand,
  packages,
  releases,
  repository,
} from "../website/src/locales/en/downloads";

function describeFeature(feature: Feature, base: string) {
  const path = base + "features/" + feature.slug;
  return {
    slug: feature.slug,
    name: feature.name,
    category: site.groups[feature.group],
    description: feature.description,
    url: path + "/",
    markdown: path + ".md",
    documentation: feature.guide
      ? repository + "/blob/main/" + feature.guide
      : undefined,
    headline: feature.headline,
    steps: feature.steps.map(([title, description]) => ({
      title,
      description,
    })),
    tip: feature.tip,
  };
}

type FeatureGuide = ReturnType<typeof describeFeature>;

function featureMarkdown(guide: FeatureGuide, heading = "#") {
  const reference = guide.documentation
    ? ` · [Documentation](${guide.documentation})`
    : "";
  return [
    heading + " " + guide.name,
    guide.description,
    guide.headline,
    heading + "# Guided example",
    ...guide.steps.map((step) => `**${step.title}** ${step.description}`),
    guide.tip,
    `[Interactive walkthrough](${guide.url})${reference}`,
  ].join("\n\n");
}

function installationGuide(base: string) {
  const archives = packages.map(
    (target) =>
      `- ${target.name} (\`${target.archive}\`). ${target.instructions}`,
  );
  return [
    "## Installation",
    `[Choose your installer](${base}#install). Check the [latest release](${releases}) for available archives or see [desktop builds](${desktopBuilds}).`,
    archives.join("\n"),
    "Linux x64 installation command",
    "\`\`\`sh\n" + installCommand + "\n\`\`\`",
  ].join("\n\n");
}

function discoveryLinks(base: string, guides: FeatureGuide[]) {
  const groups = site.groups.map((category) => {
    const links = guides
      .filter((guide) => guide.category === category)
      .map(
        (guide) => `- [${guide.name}](${guide.markdown}): ${guide.description}`,
      );
    return `## ${category}\n\n${links.join("\n")}`;
  });
  return [
    "## Website",
    [
      `- [CodeBun](${base})`,
      `- [Overview and installation](${base}index.md)`,
      `- [Feature catalog](${base}features/)`,
      `- [Feature index in JSON](${base}features.json)`,
      `- [Full guide](${base}llms-full.txt)`,
    ].join("\n"),
    ...groups,
  ].join("\n\n");
}

export async function writeAgentGuides(
  directory: string,
  origin: string | undefined,
  overview: string,
) {
  const base = (origin ?? "") + site.home;
  const guides = features.map((feature) => describeFeature(feature, base));
  const introduction = overview.trim() + "\n\n" + installationGuide(base);
  const home =
    introduction + `\n\n[Explore all features](${base}features.md)\n`;
  const index = discoveryLinks(base, guides);
  const fullGuide = guides
    .map((guide) => featureMarkdown(guide, "##"))
    .join("\n\n");
  await Bun.write(join(directory, "index.md"), home);
  await Bun.write(
    join(directory, "features.md"),
    "# CodeBun features\n\n" + index + "\n",
  );
  await Bun.write(
    join(directory, "llms.txt"),
    overview.trim() + "\n\n" + index + "\n",
  );
  await Bun.write(
    join(directory, "llms-full.txt"),
    introduction + "\n\n" + fullGuide + "\n",
  );
  await Bun.write(
    join(directory, "features.json"),
    JSON.stringify(guides, null, 2) + "\n",
  );
  for (const guide of guides) {
    await Bun.write(
      join(directory, "features", guide.slug + ".md"),
      featureMarkdown(guide) + "\n",
    );
  }
}
