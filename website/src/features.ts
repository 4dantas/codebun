export type Scene =
  | { screen: string; alt: string }
  | {
      kind:
        | "branches"
        | "workers"
        | "team"
        | "tree"
        | "chat"
        | "diff"
        | "code"
        | "tasks"
        | "bars"
        | "browser"
        | "machines"
        | "speech"
        | "terminal"
        | "board";
      title: string;
      lines: string[];
    };

type Step = [label: string, explanation: string, scene: Scene];

export type Feature = {
  slug: string;
  name: string;
  headline: string;
  description: string;
  group: 0 | 1 | 2 | 3;
  icon: string;
  guide?: string;
  steps: [Step, Step, Step];
  tip: string;
};
