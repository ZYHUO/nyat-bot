export const MCP_ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
export const MCP_ENV_PLACEHOLDER_PATTERN = /\$\{([A-Z][A-Z0-9_]*)\}/g;
export const MCP_ENV_GRANT_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}:[a-z0-9][a-z0-9-]{1,63}:[A-Z][A-Z0-9_]*$/;

export function envPlaceholders(value: string): string[] {
  return [...value.matchAll(/\$\{([^}]*)\}/g)].map(match => match[1] ?? '');
}

export function unsupportedEnvPlaceholders(value: string): string[] {
  return envPlaceholders(value).filter(name => !MCP_ENV_NAME_PATTERN.test(name));
}
