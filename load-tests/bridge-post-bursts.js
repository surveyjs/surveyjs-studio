// Bursts of the old API's `post` through the bridge to one test survey (hosted Step 11): the
// arrival rate ramps up to a peak, holds it and drops, a few times. Each request stores a real
// response in the test target, which is wiped afterwards. Run with k6 from an operator's machine
// against the test host names, never in CI. docs/operations/load-test.md has the settings.
/* global __ENV */
import { check } from "k6";
import exec from "k6/execution";
import http from "k6/http";
import { Counter } from "k6/metrics";
import {
  baseUrl,
  burstStages,
  guid,
  positiveInteger,
  positiveNumber,
  postBody,
  usersFor,
} from "./lib.js";

const bridge = baseUrl(__ENV, "LOAD_BRIDGE_URL");
const postId = guid(__ENV, "LOAD_POST_ID");
const peak = positiveNumber(__ENV, "LOAD_POST_PEAK_PER_SECOND", 5);

/** `429`s: Studio's per-address limit refused the write (raise it on the test server for the run). */
const rateLimited = new Counter("bridge_rate_limited");

export const options = {
  scenarios: {
    postBursts: {
      executor: "ramping-arrival-rate",
      startRate: 0,
      timeUnit: "1s",
      preAllocatedVUs: usersFor(peak, 1),
      maxVUs: usersFor(peak, 10),
      stages: burstStages({
        peak,
        bursts: positiveInteger(__ENV, "LOAD_POST_BURSTS", 3),
        rampUpSeconds: positiveInteger(__ENV, "LOAD_POST_RAMP_SECONDS", 30),
        holdSeconds: positiveInteger(__ENV, "LOAD_POST_HOLD_SECONDS", 30),
        restSeconds: positiveInteger(__ENV, "LOAD_POST_REST_SECONDS", 60),
      }),
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.99"],
    bridge_rate_limited: ["count<1"],
  },
};

export default function () {
  const answers = { loadTest: `iteration ${exec.scenario.iterationInTest}` };
  const response = http.post(`${bridge}/public/Survey/post`, postBody(postId, answers), {
    headers: { "content-type": "application/json" },
    tags: { name: "post" },
  });
  if (response.status === 429) rateLimited.add(1);
  check(response, { "post 200": (r) => r.status === 200 });
}
