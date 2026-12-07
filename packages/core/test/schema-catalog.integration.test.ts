import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeColumnOptions } from "./support/schema-catalog.ts";

test("column options ignore only internal pg_attver values", () => {
  assert.equal(normalizeColumnOptions(null), null);
  assert.equal(normalizeColumnOptions([]), null);
  assert.equal(normalizeColumnOptions(["pg_attver=1"]), null);
  assert.deepEqual(
    normalizeColumnOptions(["n_distinct=0.5", "pg_attver=1"]),
    normalizeColumnOptions(["n_distinct=0.5", "pg_attver=2"]),
  );
  assert.notDeepEqual(
    normalizeColumnOptions(["n_distinct=0.5", "pg_attver=1"]),
    normalizeColumnOptions(["n_distinct=0.8", "pg_attver=1"]),
  );
  assert.deepEqual(
    normalizeColumnOptions(["pg_attver_extra=1", "other=pg_attver=1"]),
    ["pg_attver_extra=1", "other=pg_attver=1"],
  );
});
