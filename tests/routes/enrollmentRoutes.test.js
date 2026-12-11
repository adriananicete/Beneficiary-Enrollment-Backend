import { describe, test } from "node:test";
import assert from "node:assert/strict";

import "../helpers/env.js";

import { makeNext, makeReq, makeRes } from "../helpers/http.js";

const { default: router } = await import("../../src/routes/enrollmentRoutes.js");
const limiters = await import("../../src/middlewares/rateLimiter.js");
const { allowInvitationOrSession } = await import(
  "../../src/middlewares/allowInvitationOrSession.js"
);

// The enrollment form's router: it needs no account, only the invitation
// token. Until 2026-10-06 six of its eight routes had no rate limit, which a
// pentest reports; until the 2026-12-08 VAPT (finding F-02) the employer list
// and the address cascade answered anybody. What is asserted is the rule, so a
// route added later without a limiter, or open to anybody, fails here rather
// than in the next pentest.

const routes = router.stack
  .filter((layer) => layer.route)
  .map(({ route }) => ({
    label: `${Object.keys(route.methods).join(",").toUpperCase()} ${route.path}`,
    path: route.path,
    handlers: route.stack.map((layer) => layer.handle),
  }));

// Every export named *Limiter. The key generators are exported too and are
// not limiters.
const allLimiters = Object.entries(limiters)
  .filter(([name]) => name.endsWith("Limiter"))
  .map(([, limiter]) => limiter);

const REFERENCE_PATHS = [
  "/classifications",
  "/employers",
  "/regions",
  "/regions/:region_code/provinces",
  "/provinces/:province_code/cities",
  "/cities/:city_code/barangays",
];

describe("the public enrollment routes", () => {
  test("the router is read correctly: all eight routes are found", () => {
    assert.equal(routes.length, 8, routes.map((route) => route.label).join(" | "));
  });

  test("every route has a rate limiter", () => {
    for (const route of routes)
      assert.ok(
        route.handlers.some((handler) => allLimiters.includes(handler)),
        `${route.label} has no rate limiter`,
      );
  });

  // The same instance on all six, so they share one budget. Six separate
  // limiters would give a caller six times the ceiling.
  test("the six reference routes share the one reference limiter", () => {
    for (const path of REFERENCE_PATHS) {
      const route = routes.find((candidate) => candidate.path === path);

      assert.ok(route, `${path} is not on the router`);
      assert.ok(
        route.handlers.includes(limiters.referenceLimiter),
        `${path} is not behind referenceLimiter`,
      );
    }
  });

  // And it runs before the controller, or it would limit nothing.
  test("the limiter comes before the controller on every reference route", () => {
    for (const path of REFERENCE_PATHS) {
      const { handlers } = routes.find((candidate) => candidate.path === path);

      assert.equal(handlers.indexOf(limiters.referenceLimiter), 0, path);
    }
  });
});

const CASCADE_PATHS = REFERENCE_PATHS.slice(2);

// The params each cascade route reads, so a refusal cannot come from a missing
// one instead of from the door.
const PARAMS = {
  "/regions/:region_code/provinces": { region_code: "13" },
  "/provinces/:province_code/cities": { province_code: "1339" },
  "/cities/:city_code/barangays": { city_code: "133901" },
};

// Runs a route's handlers in order, limiters left out, until one refuses or
// answers. The limiters are left out because they are not what refuses here.
const callAnonymously = async (path) => {
  const { handlers } = routes.find((candidate) => candidate.path === path);
  const req = makeReq({ params: PARAMS[path] ?? {} });
  const res = makeRes();

  for (const handler of handlers.filter((candidate) => !allLimiters.includes(candidate))) {
    const next = makeNext();
    await handler(req, res, next);

    if (next.refusal()) return { refusal: next.refusal() };
    if (res.body !== null) return { answered: res.body };
  }

  return {};
};

describe("the reference routes — closed to an anonymous caller (VAPT F-02)", () => {
  // The cascade is read by the enrollment form (token) and by signed-in
  // screens (session), so it sits behind the door that takes either.
  test("the four cascade routes are behind allowInvitationOrSession, between the limiter and the controller", () => {
    for (const path of CASCADE_PATHS) {
      const { handlers } = routes.find((candidate) => candidate.path === path);

      assert.equal(handlers.indexOf(allowInvitationOrSession), 1, path);
      assert.equal(handlers.length, 3, path);
    }
  });

  // What the VAPT did: each route called with no token and no cookie. None of
  // them may answer; the two token routes say the token is missing, and the
  // cascade says there is no session. Refused before the database, so this
  // runs without one.
  for (const [path, expected] of [
    ["/classifications", { statusCode: 400, message: "Token is required" }],
    ["/employers", { statusCode: 400, message: "Token is required" }],
    ...CASCADE_PATHS.map((path) => [path, { statusCode: 401, message: "Unauthorized: No token provided." }]),
  ])
    test(`${path} refuses a caller with no token and no session`, async () => {
      const outcome = await callAnonymously(path);

      assert.equal(outcome.answered, undefined, `${path} answered an anonymous caller`);
      assert.deepEqual(outcome.refusal, expected);
    });
});
