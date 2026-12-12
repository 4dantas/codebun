const ENVIRONMENT_EXPRESSION = /^(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-([\s\S]*))?$/;
const VARIABLE_REFERENCE = /\$\{([^}]+)\}/g;
const SAFE_IMPORTED_REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/i;

export function isPortableMcpReference(template: string): boolean {
  return [...template.matchAll(VARIABLE_REFERENCE)].some(([, expression]) =>
    expression === "workspaceFolder" || ENVIRONMENT_EXPRESSION.test(expression!),
  );
}

export function isImportableMcpReference(template: string): boolean {
  return SAFE_IMPORTED_REFERENCE.test(template);
}

export function expandMcpReferences(
  template: string,
  options: {
    workspaceFolder?: string;
    missingVariables: Set<string>;
    expandOther?: (expression: string) => string;
  },
): string {
  return template.replace(VARIABLE_REFERENCE, (reference, expression: string) => {
    const environment = ENVIRONMENT_EXPRESSION.exec(expression);
    if (expression === "workspaceFolder") {
      if (options.workspaceFolder !== undefined) return options.workspaceFolder;
      options.missingVariables.add(expression);
      return "";
    }
    if (!environment) return options.expandOther?.(expression) ?? reference;
    const [, name, fallback] = environment;
    const environmentValue = process.env[name!];
    if (fallback !== undefined) return environmentValue || fallback;
    if (environmentValue === undefined) options.missingVariables.add(name!);
    return environmentValue ?? "";
  });
}
