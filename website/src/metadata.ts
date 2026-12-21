import { packages, repository } from "./locales/en/downloads";
import { site } from "./locales/en/site";

interface PageMetadata {
  title: string;
  description: string;
  url: string;
  home: string;
  feature?: string;
}

export function describePage({
  title,
  description,
  url,
  home,
  feature,
}: PageMetadata) {
  const catalog = home + "features/";
  const website = { "@id": home + "#website" };
  const application = { "@id": home + "#application" };
  const isHome = url === home;
  const graph = [
    {
      ...website,
      "@type": "WebSite",
      name: "CodeBun",
      url: home,
      inLanguage: site.lang,
    },
    {
      ...application,
      "@type": "SoftwareApplication",
      name: "CodeBun",
      description: site.description,
      applicationCategory: "DeveloperApplication",
      operatingSystem: packages.map((target) => target.name),
      license: repository + "/blob/main/LICENSE",
      url: home,
      sameAs: repository,
      installUrl: home + "#install",
    },
    {
      "@type": url === catalog ? "CollectionPage" : "WebPage",
      url,
      name: title,
      description,
      inLanguage: site.lang,
      isPartOf: website,
      about: application,
      breadcrumb: isHome ? undefined : breadcrumbs(home, url, feature),
    },
  ];
  return { "@context": "https://schema.org", "@graph": graph };
}

function breadcrumbs(home: string, url: string, feature?: string) {
  const trail = [
    ["CodeBun", home],
    [site.navigation[1], home + "features/"],
  ];
  if (feature) trail.push([feature, url]);
  return {
    "@type": "BreadcrumbList",
    itemListElement: trail.map(([name, item], index) => ({
      "@type": "ListItem",
      position: index + 1,
      name,
      item,
    })),
  };
}
