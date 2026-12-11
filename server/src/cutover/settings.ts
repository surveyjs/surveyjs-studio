import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export type CutoverSettings = {
  studioUrl: string;
  bridgeUrl: string;
  forwardedPath: string;
  todayStudioUrl: string;
  oldServiceUrl: string;
  /** The command prefix that reaches the server (for example `ssh host`); empty runs locally. */
  remote: readonly string[];
  /** Paths as the server-side command sees them. */
  sourceEnv: string;
  targetEnv: string;
  /**
   * Optional (`CUTOVER_SKIP_RESPONSES`): the copy's `--skip-responses` file, passed to delta,
   * reconcile and verify, which refuse to run without the list the copy recorded.
   */
  skipResponses?: string;
  apiToken: string;
  accessKey: string;
  publicSurveyId: string;
};

/** Thrown when the settings file is unreadable or has missing or invalid names; never a value. */
export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsError";
  }
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

const urlNames = [
  ["studioUrl", "CUTOVER_STUDIO_URL"],
  ["bridgeUrl", "CUTOVER_BRIDGE_URL"],
  ["todayStudioUrl", "CUTOVER_TODAY_STUDIO_URL"],
  ["oldServiceUrl", "CUTOVER_OLD_SERVICE_URL"],
] as const;

const textNames = [
  ["forwardedPath", "CUTOVER_FORWARDED_PATH"],
  ["sourceEnv", "CUTOVER_SOURCE_ENV"],
  ["targetEnv", "CUTOVER_TARGET_ENV"],
  ["apiToken", "CUTOVER_API_TOKEN"],
  ["accessKey", "CUTOVER_ACCESS_KEY"],
  ["publicSurveyId", "CUTOVER_PUBLIC_SURVEY_ID"],
] as const;

function httpsOrLoopback(text: string): boolean {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname))
  );
}

/** Reads the settings from the file only (the environment is not consulted). */
export function loadSettings(file: string): CutoverSettings {
  let values: Record<string, string>;
  try {
    values = parseEnv(readFileSync(file, "utf8")) as Record<string, string>;
  } catch {
    throw new SettingsError(`cannot read the settings file ${file}`);
  }
  const missing: string[] = [];
  const invalid: string[] = [];
  const out: Record<string, string> = {};
  for (const [key, name] of textNames) {
    const value = (values[name] ?? "").trim();
    if (value === "") missing.push(name);
    out[key] = value;
  }
  for (const [key, name] of urlNames) {
    const value = (values[name] ?? "").trim();
    if (value === "") missing.push(name);
    else if (!httpsOrLoopback(value)) invalid.push(name);
    out[key] = value;
  }
  const skipResponses = (values.CUTOVER_SKIP_RESPONSES ?? "").trim();
  if (skipResponses !== "") out.skipResponses = skipResponses;
  for (const [key, name] of [
    ["sourceEnv", "CUTOVER_SOURCE_ENV"],
    ["targetEnv", "CUTOVER_TARGET_ENV"],
    ["skipResponses", "CUTOVER_SKIP_RESPONSES"],
  ] as const) {
    // ssh re-joins its argv into one remote shell string, so such a path is refused outright.
    const path = out[key] ?? "";
    if (path !== "" && !/^[A-Za-z0-9_./:@%+=,-]+$/.test(path)) invalid.push(name);
  }
  if (missing.length > 0 || invalid.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`missing: ${missing.join(", ")}`);
    if (invalid.length > 0) {
      parts.push(
        `invalid (URLs need https, http only for localhost, 127.0.0.1 or [::1]; server paths take no whitespace or shell characters): ${invalid.join(", ")}`,
      );
    }
    throw new SettingsError(`the settings file has ${parts.join("; ")}`);
  }
  const remote = (values.CUTOVER_REMOTE ?? "").split(/\s+/).filter((part) => part !== "");
  return { ...(out as Omit<CutoverSettings, "remote">), remote };
}

/** Replaces the API token and the access key, raw and URL-encoded, with `***`. */
export function mask(text: string, settings: CutoverSettings): string {
  const secrets = new Set<string>();
  for (const secret of [settings.apiToken, settings.accessKey]) {
    if (secret === "") continue;
    secrets.add(secret);
    secrets.add(encodeURIComponent(secret));
    secrets.add(encodeURI(secret));
    secrets.add(new URLSearchParams({ k: secret }).toString().slice(2));
  }
  // Longest first, so an encoded form containing another form is replaced whole.
  let result = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    result = result.split(secret).join("***");
  }
  return result;
}
