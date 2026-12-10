// The scheduled job's load through the bridge (hosted Step 11): `getSurvey` at a steady rate over
// the operator's list of survey ids, in order and again, as the job re-reads its fixed set. Reads
// only. Run with k6 from an operator's machine against the test host names, never in CI.
// docs/operations/load-test.md has the settings.
/* global __ENV, open */
import { check } from "k6";
import exec from "k6/execution";
import http from "k6/http";
import { Counter } from "k6/metrics";
import { baseUrl, duration, nth, parseIdList, positiveNumber, required, usersFor } from "./lib.js";

const bridge = baseUrl(__ENV, "LOAD_BRIDGE_URL");
const ids = parseIdList(open(required(__ENV, "LOAD_SURVEY_IDS_FILE")));
const perMinute = positiveNumber(__ENV, "LOAD_GET_SURVEY_PER_MINUTE", 30);

/** `429`s: the bridge had no cached copy when Studio refused the read for rate reasons. */
const rateLimited = new Counter("bridge_rate_limited");

export const options = {
  scenarios: {
    getSurvey: {
      executor: "constant-arrival-rate",
      rate: perMinute,
      timeUnit: "1m",
      duration: duration(__ENV, "LOAD_DURATION", "5m"),
      preAllocatedVUs: usersFor(perMinute / 60, 2),
      maxVUs: usersFor(perMinute / 60, 10),
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.99"],
    bridge_rate_limited: ["count<1"],
  },
};

export default function () {
  const surveyId = nth(ids, exec.scenario.iterationInTest);
  const response = http.get(
    `${bridge}/public/Survey/getSurvey?surveyId=${encodeURIComponent(surveyId)}`,
    { tags: { name: "getSurvey" } },
  );
  if (response.status === 429) rateLimited.add(1);
  check(response, {
    "getSurvey 200": (r) => r.status === 200,
    "getSurvey answers a survey": (r) => typeof r.body === "string" && r.body.startsWith("{"),
  });
}
