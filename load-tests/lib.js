// The load tests' pure helpers (hosted Step 11): reading the operator's settings and files, the
// `post` body, the burst stages and the targets. No k6 imports, so vitest can load this file too.
// Errors name a setting or a line number, never a value: the values are private (rule 6).

/**
 * The scale targets in milliseconds (ADR 0033, Readiness), as `pnpm scale:check` has them. The
 * Table's and the Summary's targets apply once results are on the server, so they are left out.
 */
export const TARGETS_MS = Object.freeze({
  listSurveys: 500,
  exportFirstByte: 1_000,
  exportTotal: 600_000,
  saveSurveyDefinition: 500,
});

/**
 * A setting that must be given.
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @returns {string}
 */
export function required(env, name) {
  const value = (env[name] ?? "").trim();
  if (value === "") throw new Error(`${name} is required`);
  return value;
}

/**
 * A positive number, or the default when the setting is absent or blank.
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
export function positiveNumber(env, name, fallback) {
  const value = (env[name] ?? "").trim();
  if (value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number`);
  return parsed;
}

/**
 * A positive whole number, or the default.
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
export function positiveInteger(env, name, fallback) {
  const parsed = positiveNumber(env, name, fallback);
  if (!Number.isInteger(parsed)) throw new Error(`${name} must be a positive whole number`);
  return parsed;
}

/**
 * A k6 duration such as `90s`, `5m` or `1h30m`, or the default.
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @param {string} fallback
 * @returns {string}
 */
export function duration(env, name, fallback) {
  const value = (env[name] ?? "").trim();
  if (value === "") return fallback;
  if (!/^(\d+(ms|s|m|h))+$/.test(value)) throw new Error(`${name} must be a duration such as 5m`);
  return value;
}

/**
 * A base URL without its trailing slashes: `http` or `https`, no query or fragment. A path is
 * kept, for a Studio served under one.
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @returns {string}
 */
export function baseUrl(env, name) {
  const value = required(env, name).replace(/\/+$/, "");
  if (!/^https?:\/\/[^/?#\s]+(\/[^?#\s]*)?$/.test(value)) {
    throw new Error(`${name} must be an http or https URL without a query`);
  }
  return value;
}

const GUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/**
 * An id the old API takes: a GUID, with or without its hyphens.
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @returns {string}
 */
export function guid(env, name) {
  const value = required(env, name);
  if (!GUID.test(value)) throw new Error(`${name} must be a GUID`);
  return value;
}

/**
 * The operator's list of survey ids: one GUID per line; blank lines and lines starting with `#`
 * are skipped. A repeated id stays, so a survey can weigh more. An error names the line only.
 * @param {string} text
 * @returns {string[]}
 */
export function parseIdList(text) {
  /** @type {string[]} */
  const ids = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    if (!GUID.test(line)) throw new Error(`the id file's line ${index + 1} is not a GUID`);
    ids.push(line);
  });
  if (ids.length === 0) throw new Error("the id file holds no survey id");
  return ids;
}

/**
 * The id for the n-th request: the list in order, again and again, as the scheduled job reads it.
 * @param {readonly string[]} ids
 * @param {number} n
 * @returns {string}
 */
export function nth(ids, n) {
  const id = ids[n % ids.length];
  if (id === undefined) throw new Error("no survey id");
  return id;
}

/**
 * The body of the old API's `post`, as the Form Library sends it: the answers as a JSON string.
 * @param {string} postId
 * @param {Record<string, unknown>} answers
 * @returns {string}
 */
export function postBody(postId, answers) {
  return JSON.stringify({ postId, surveyResult: JSON.stringify(answers) });
}

/**
 * The stages of a `ramping-arrival-rate` scenario: each burst ramps up to the peak, holds it and
 * drops to nothing, then the rate rests at nothing before the next.
 * @param {{ peak: number, bursts: number, rampUpSeconds: number, holdSeconds: number, restSeconds: number }} shape
 * @returns {{ target: number, duration: string }[]}
 */
export function burstStages({ peak, bursts, rampUpSeconds, holdSeconds, restSeconds }) {
  /** @type {{ target: number, duration: string }[]} */
  const stages = [];
  for (let i = 0; i < bursts; i++) {
    stages.push({ target: peak, duration: `${rampUpSeconds}s` });
    stages.push({ target: peak, duration: `${holdSeconds}s` });
    stages.push({ target: 0, duration: "1s" });
    if (i < bursts - 1) stages.push({ target: 0, duration: `${restSeconds}s` });
  }
  return stages;
}

/**
 * How many virtual users a rate needs when each request takes up to `slowSeconds`: at least one.
 * @param {number} perSecond
 * @param {number} slowSeconds
 * @returns {number}
 */
export function usersFor(perSecond, slowSeconds) {
  return Math.max(1, Math.ceil(perSecond * slowSeconds));
}
