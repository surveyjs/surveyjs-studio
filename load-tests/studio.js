// Studio's owner operations under load (hosted Step 11), through the HTTP API with an API token,
// the routes `pnpm scale:check` times: the survey list, pages of the results and the export of the
// largest sampled survey, and saves of a survey's definition. The thresholds are the targets of
// ADR 0033 (Readiness). Run with k6 from an operator's machine against the test host names, never
// in CI. The saves change the survey; the test target is wiped afterwards.
// docs/operations/load-test.md has the settings.
/* global __ENV */
import { check } from "k6";
import http from "k6/http";
import { Trend } from "k6/metrics";
import {
  TARGETS_MS,
  baseUrl,
  duration,
  positiveInteger,
  positiveNumber,
  required,
  usersFor,
} from "./lib.js";

const api = `${baseUrl(__ENV, "LOAD_STUDIO_URL")}/api/v1`;
const token = required(__ENV, "LOAD_STUDIO_TOKEN");
const listToken = (__ENV.LOAD_LIST_TOKEN ?? "").trim() || token;
const surveyId = required(__ENV, "LOAD_SURVEY_ID");
const saveSurveyId = (__ENV.LOAD_SAVE_SURVEY_ID ?? "").trim() || surveyId;
const survey = `${api}/surveys/${encodeURIComponent(surveyId)}`;
const saved = `${api}/surveys/${encodeURIComponent(saveSurveyId)}/definition`;
const resultsPages = positiveInteger(__ENV, "LOAD_RESULTS_PAGES", 3);
const runFor = duration(__ENV, "LOAD_DURATION", "2m");

const listPerMinute = positiveNumber(__ENV, "LOAD_LIST_PER_MINUTE", 30);
const resultsPerMinute = positiveNumber(__ENV, "LOAD_RESULTS_PER_MINUTE", 6);

const listSurveys = new Trend("studio_list_surveys", true);
const resultsPage = new Trend("studio_results_page", true);
const exportFirstByte = new Trend("studio_export_first_byte", true);
const exportTotal = new Trend("studio_export_total", true);
const saveDefinition = new Trend("studio_save_definition", true);

const bearer = (value) => ({ authorization: `Bearer ${value}` });

export const options = {
  scenarios: {
    list: {
      executor: "constant-arrival-rate",
      exec: "list",
      rate: listPerMinute,
      timeUnit: "1m",
      duration: runFor,
      preAllocatedVUs: usersFor(listPerMinute / 60, 2),
      maxVUs: usersFor(listPerMinute / 60, 10),
    },
    results: {
      executor: "constant-arrival-rate",
      exec: "results",
      rate: resultsPerMinute,
      timeUnit: "1m",
      duration: runFor,
      preAllocatedVUs: usersFor(resultsPerMinute / 60, 2 * resultsPages),
      maxVUs: usersFor(resultsPerMinute / 60, 10 * resultsPages),
    },
    // One save at a time: each sends the ETag of its own read, as the editor does.
    save: {
      executor: "constant-arrival-rate",
      exec: "save",
      rate: positiveNumber(__ENV, "LOAD_SAVE_PER_MINUTE", 12),
      timeUnit: "1m",
      duration: runFor,
      preAllocatedVUs: 1,
      maxVUs: 1,
    },
    // The export runs alongside the others, one at a time; the last one may outlast them.
    export: {
      executor: "shared-iterations",
      exec: "exportAll",
      vus: 1,
      iterations: positiveInteger(__ENV, "LOAD_EXPORT_RUNS", 1),
      maxDuration: "15m",
    },
  },
  thresholds: {
    checks: ["rate>0.99"],
    studio_list_surveys: [`p(95)<${TARGETS_MS.listSurveys}`],
    studio_export_first_byte: [`p(95)<${TARGETS_MS.exportFirstByte}`],
    studio_export_total: [`p(95)<${TARGETS_MS.exportTotal}`],
    studio_save_definition: [`p(95)<${TARGETS_MS.saveSurveyDefinition}`],
  },
};

export function list() {
  const response = http.get(`${api}/surveys`, {
    headers: bearer(listToken),
    tags: { name: "listSurveys" },
  });
  if (check(response, { "listSurveys 200": (r) => r.status === 200 })) {
    listSurveys.add(response.timings.duration);
  }
}

export function results() {
  let cursor = null;
  for (let page = 0; page < resultsPages; page++) {
    const query = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
    const response = http.get(`${survey}/results${query}`, {
      headers: bearer(token),
      tags: { name: "listResults" },
    });
    if (!check(response, { "listResults 200": (r) => r.status === 200 })) return;
    resultsPage.add(response.timings.duration);
    cursor = response.json("nextCursor");
    if (typeof cursor !== "string") return;
  }
}

export function exportAll() {
  // The body is dropped as it arrives: the export of the largest survey may not fit in memory.
  const response = http.get(`${survey}/results/export?format=csv`, {
    headers: bearer(token),
    responseType: "none",
    timeout: "11m",
    tags: { name: "exportResults" },
  });
  if (check(response, { "exportResults 200": (r) => r.status === 200 })) {
    exportFirstByte.add(response.timings.sending + response.timings.waiting);
    exportTotal.add(response.timings.duration);
  }
}

export function save() {
  const current = http.get(saved, {
    headers: bearer(token),
    tags: { name: "getSurveyDefinition" },
  });
  if (!check(current, { "getSurveyDefinition 200": (r) => r.status === 200 })) return;
  const definition = Object.assign({}, current.json(), { loadTestAt: Date.now() });
  const response = http.put(saved, JSON.stringify(definition), {
    headers: Object.assign(bearer(token), {
      "content-type": "application/json",
      "if-match": current.headers.Etag || "*",
    }),
    tags: { name: "saveSurveyDefinition" },
  });
  if (check(response, { "saveSurveyDefinition 204": (r) => r.status === 204 })) {
    saveDefinition.add(response.timings.duration);
  }
}
