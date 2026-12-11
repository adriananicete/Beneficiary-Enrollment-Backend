import { describe, test } from "node:test";
import assert from "node:assert/strict";

import "../helpers/env.js";
import { makeNext, makeReq, makeRes } from "../helpers/http.js";

const { getEmployers } = await import("../../src/controllers/enrollmentController.js");

// GET /enrollment/employers answered anybody with every active company until
// the 2026-12-08 VAPT (finding F-02). It needs the invitation token now, and is
// checked before the database the way GET /enrollment/classifications is.
// getPool is never reached, so these run without one.
describe("getEmployers — refused before the database", () => {
  // The anonymous request the VAPT made.
  test("no token is 400", async () => {
    const next = makeNext();

    await getEmployers(makeReq(), makeRes(), next);

    assert.deepEqual(next.refusal(), { statusCode: 400, message: "Token is required" });
  });

  // 404, the answer a token that does not exist gets. A token sent twice
  // (?token=a&token=b) arrives as an array and is refused the same way.
  for (const [label, token] of [
    ["too long", "a".repeat(65)],
    ["not hex", "z".repeat(64)],
    ["sent twice", ["a".repeat(64), "b".repeat(64)]],
  ])
    test(`a token that cannot be one (${label}) is 404`, async () => {
      const next = makeNext();
      const res = makeRes();

      await getEmployers(makeReq({ query: { token } }), res, next);

      assert.deepEqual(next.refusal(), { statusCode: 404, message: "Invitation not found" });
      assert.equal(res.body, null);
    });
});
