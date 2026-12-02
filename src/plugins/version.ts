function compareNumericIdentifier(left: string, right: string): number {
  const a = left.replace(/^0+/, '') || '0';
  const b = right.replace(/^0+/, '') || '0';
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Strict SemVer precedence for schema-validated versions; build metadata is ignored. */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string) => {
    const withoutBuild = value.split('+', 1)[0]!;
    const dash = withoutBuild.indexOf('-');
    const core = (dash >= 0 ? withoutBuild.slice(0, dash) : withoutBuild).split('.');
    const prerelease = dash >= 0 ? withoutBuild.slice(dash + 1).split('.') : [];
    return { core, prerelease };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = compareNumericIdentifier(a.core[index]!, b.core[index]!);
    if (difference) return difference;
  }
  if (!a.prerelease.length || !b.prerelease.length) {
    if (a.prerelease.length === b.prerelease.length) return 0;
    return a.prerelease.length ? -1 : 1;
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const numericX = /^\d+$/.test(x);
    const numericY = /^\d+$/.test(y);
    if (numericX && numericY) return compareNumericIdentifier(x, y);
    if (numericX !== numericY) return numericX ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}
