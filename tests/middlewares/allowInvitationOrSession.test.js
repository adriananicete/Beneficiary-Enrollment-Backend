import { describe, test } from "node:test";
import assert from "node:assert/strict";

import "../helpers/env.js";
import { makeNext, makeReq, makeRes } from "../helpers/http.js";

const { createAllowInvitationOrSession, allowInvitationOrSession } = await import(
  "../../src/middlewares/allowInvitationOrSession.js"
);
const { AppError } = await import("../../src/utils/AppError.js");

// The door to the address cascade since the 2026-12-08 VAPT (finding F-02):
// an anonymous caller could read it. Two callers have a right to it: the
// enrollment form, which holds the invitation token and no session, and a
// signed-in screen such as the employee's change request form, which holds a
// session and no token. Anybody else is refused.

const LINK = "a".repeat(64);
const POOL = { fake: "pool" };

const run = async ({
  query = {},
  cookies = {},
  openInvitation = async () => ({ invitation_id: 54 }),
  requireSession = async (req, res, next) => next(),
} = {}) => {
  const asked = { getPool: 0, openInvitation: [], requireSession: 0 };

  const middleware = createAllowInvitationOrSession({
    getPool: async () => {
      asked.getPool += 1;
      return POOL;
    },
    openInvitation: async (pool, token) => {
      asked.openInvitation.push({ pool, token });
      return openInvitation(pool, token);
    },
    requireSession: async (req, res, next) => {
      asked.requireSession += 1;
      return requireSession(req, res, next);
    },
  });

  const next = makeNext();
  await middleware(makeReq({ query, cookies }), makeRes(), next);

  return { next, asked };
};

const refuseSession = async (req, res, next) =>
  next(new AppError("Unauthorized: No token provided.", 401));

describe("allowInvitationOrSession — without an invitation token", () => {
  // The anonymous caller the VAPT used: no token and no session. The session
  // check is what refuses it, and no invitation is looked up.
  test("is decided by the session check, which refuses an anonymous caller", async () => {
    const { next, asked } = await run({ requireSession: refuseSession });

    assert.deepEqual(next.refusal(), { statusCode: 401, message: "Unauthorized: No token provided." });
    assert.equal(asked.requireSession, 1);
    assert.equal(asked.openInvitation.length, 0);
  });

  // The change request form: a signed-in employee with no invitation.
  test("passes a caller whose session the session check accepts", async () => {
    const { next, asked } = await run({ cookies: { token: "session" } });

    assert.ok(next.passed());
    assert.equal(asked.getPool, 0);
  });

  // ?token= with nothing after it is no token at all, not a bad one, so the
  // session decides, the way GET /enrollment/classifications treats it.
  test("an empty token is treated as none", async () => {
    const { next, asked } = await run({ query: { token: "" }, requireSession: refuseSession });

    assert.equal(next.refusal().statusCode, 401);
    assert.equal(asked.requireSession, 1);
  });
});

describe("allowInvitationOrSession — with an invitation token", () => {
  // The enrollment form: an open invitation and no session.
  test("passes an open invitation without asking for a session", async () => {
    const { next, asked } = await run({ query: { token: LINK }, requireSession: refuseSession });

    assert.ok(next.passed());
    assert.deepEqual(asked.openInvitation, [{ pool: POOL, token: LINK }]);
    assert.equal(asked.requireSession, 0);
  });

  // Checked before the database, as every other invitation route checks it.
  // A token sent twice (?token=a&token=b) arrives as an array.
  for (const [label, token] of [
    ["too long", "a".repeat(65)],
    ["not hex", "z".repeat(64)],
    ["sent twice", [LINK, "b".repeat(64)]],
  ])
    test(`a token that cannot be one (${label}) is 404, and nothing is asked`, async () => {
      const { next, asked } = await run({ query: { token } });

      assert.deepEqual(next.refusal(), { statusCode: 404, message: "Invitation not found" });
      assert.equal(asked.getPool, 0);
      assert.equal(asked.requireSession, 0);
    });

  // A link the submit would refuse reads nothing either: the same refusals,
  // passed on as they are.
  for (const [statusCode, message] of [
    [404, "Invitation not found"],
    [410, "This invitation has expired. Please ask your HR to resend it."],
    [409, "You have already submitted an enrollment"],
  ])
    test(`a link the submit refuses with ${statusCode} is refused the same way`, async () => {
      const { next } = await run({
        query: { token: LINK },
        openInvitation: async () => {
          throw new AppError(message, statusCode);
        },
      });

      assert.deepEqual(next.refusal(), { statusCode, message });
    });

  // The token decides when one is sent: a session in the same browser does not
  // turn a bad link into a good one.
  test("a refused link stays refused even with a session cookie", async () => {
    const { next, asked } = await run({
      query: { token: LINK },
      cookies: { token: "session" },
      openInvitation: async () => {
        throw new AppError("Invitation not found", 404);
      },
    });

    assert.equal(next.refusal().statusCode, 404);
    assert.equal(asked.requireSession, 0);
  });

  // A database failure is not a refusal: it goes on to the error handler
  // as it is, which answers 500.
  test("a database failure is passed on", async () => {
    const failure = new Error("connection lost");
    const { next } = await run({
      query: { token: LINK },
      openInvitation: async () => {
        throw failure;
      },
    });

    assert.equal(next.calls[0], failure);
  });
});

// The wired middleware, not the factory: its session check must be the real
// verifyToken. With no token and no cookie that refuses before the database,
// so this runs without one.
describe("allowInvitationOrSession — as the routes use it", () => {
  test("refuses an anonymous caller with verifyToken's 401", async () => {
    const next = makeNext();

    await allowInvitationOrSession(makeReq(), makeRes(), next);

    assert.deepEqual(next.refusal(), { statusCode: 401, message: "Unauthorized: No token provided." });
  });
});
