const FALLBACK_VERSION = '1.11.0';
const DEFAULT_MIN_APP_VERSION = '4.0.0';
const DEFAULT_RECOMMENDED_APP_VERSION = '4.1.0';

export const APP_VERSION = '1.11.0';
export const APP_NAME = 'BeeCount Cloud';
export const APP_VERSION_HEADER = 'X-BeeCount-App-Version';

export type VersionPolicy = {
  version: string;
  minAppVersion: string;
  recommendedAppVersion: string;
};

type VersionEnv = {
  APP_VERSION?: string;
  MIN_APP_VERSION?: string;
  RECOMMENDED_APP_VERSION?: string;
};

export function resolveVersionPolicy(env?: VersionEnv): VersionPolicy {
  return {
    version: (env?.APP_VERSION || APP_VERSION).trim(),
    minAppVersion: (env?.MIN_APP_VERSION || DEFAULT_MIN_APP_VERSION).trim(),
    recommendedAppVersion: (env?.RECOMMENDED_APP_VERSION || DEFAULT_RECOMMENDED_APP_VERSION).trim(),
  };
}

export function parseSemver(raw: string | null | undefined): [number, number, number] | null {
  if (!raw || typeof raw !== 'string') return null;
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:$|[+\-\s(])/i.exec(raw);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isVersionBelow(
  current: string | null | undefined,
  required: string | null | undefined,
): boolean {
  const cur = parseSemver(current);
  const req = parseSemver(required);
  if (cur === null || req === null || cur[0] === 0) return false;
  if (cur[0] !== req[0]) return cur[0] < req[0];
  if (cur[1] !== req[1]) return cur[1] < req[1];
  return cur[2] < req[2];
}

export function extractClientAppVersion(
  getHeader: (name: string) => string | undefined | null,
): string | null {
  const value = getHeader(APP_VERSION_HEADER) ?? getHeader(APP_VERSION_HEADER.toLowerCase());
  if (!value) return null;
  const cleaned = value.trim();
  return cleaned ? cleaned.slice(0, 64) : null;
}
