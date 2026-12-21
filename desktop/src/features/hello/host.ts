import type { Locale, FeatureService } from "../api/host";
import type { Notices, Requests } from "./shared";

const messages: Record<Locale, { greeting: (name: string) => string }> = {
  pt: { greeting: (name) => `Olá, ${name}!` },
  de: { greeting: (name) => `Hallo, ${name}!` },
  en: { greeting: (name) => `Hello, ${name}!` },
  es: { greeting: (name) => `¡Hola, ${name}!` },
  fr: { greeting: (name) => `Bonjour, ${name} !` },
};

const service: FeatureService<Requests, Notices> = (context) => {
  const count = () => Number(context.preference("count") ?? 0);
  return {
    handlers: {
      greet: ({ name }) => {
        const greetedName =
          String(name ?? "").trim() || context.workspace().name;
        const next = count() + 1;
        context.setPreference("count", String(next));
        context.emit("greeted", { name: greetedName, count: next });
        return {
          text: messages[context.locale()].greeting(greetedName),
          count: next,
        };
      },
      count,
      reset: () => context.setPreference("count", "0"),
    },
  };
};

export default service;
