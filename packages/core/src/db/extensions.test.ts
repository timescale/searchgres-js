import assert from "node:assert/strict";
import { test } from "node:test";
import type postgres from "postgres";
import { ExtensionError } from "../errors.ts";
import { getExtensionInfo, REQUIRED_EXTENSIONS } from "./extensions.ts";

function sqlWithVersion(version: string): postgres.ISql {
  return (() =>
    Promise.resolve([
      { extversion: version, nspname: "public", default_version: version },
    ])) as unknown as postgres.ISql;
}

test("checks the required extension version boundaries", async () => {
  for (const [name, minimum, previous] of [
    ["vector", "0.8.7", "0.8.6"],
    ["pg_textsearch", "1.6.1", "1.6.0"],
  ] as const) {
    const requirement = REQUIRED_EXTENSIONS.find((item) => item.name === name);
    assert.ok(requirement);
    assert.equal(requirement.minimumVersion, minimum);
    await assert.rejects(
      () => getExtensionInfo(sqlWithVersion(previous), requirement),
      (error: unknown) => {
        assert.ok(error instanceof ExtensionError);
        assert.equal(error.reason, "too_old");
        assert.equal(error.foundVersion, previous);
        return true;
      },
    );
    assert.deepEqual(
      await getExtensionInfo(sqlWithVersion(minimum), requirement),
      {
        name,
        version: minimum,
      },
    );
  }
});
