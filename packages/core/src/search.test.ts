import assert from "node:assert/strict";
import { test } from "node:test";
import { InvalidInputError } from "../src/errors.ts";
import { Index } from "../src/open-index.ts";
import { noTruncation } from "../src/truncate.ts";

// A handle whose pool is never reached: every case below fails validation
// before any SQL runs, so the fake `sql` is safe.
function fakeIndex(): Index {
  return new Index({
    sql: (() => {
      throw new Error("sql should not be called for invalid input");
    }) as never,
    schema: "sgtest_validation",
    vectorType: "halfvec",
    dimensions: 4,
    vectorIndex: "hnsw",
    embedding: {} as never,
    truncate: noTruncation,
  });
}

async function rejects(options: unknown): Promise<void> {
  await assert.rejects(
    () => fakeIndex().search(options as never),
    InvalidInputError,
  );
}

test("rejects providing both semantic text and a vector", async () => {
  await rejects({ semantic: "hello", vector: [1, 0, 0, 0] });
});

test("rejects semanticThreshold without a semantic arm", async () => {
  await rejects({ fulltext: "hello", semanticThreshold: 0.5 });
});

test("rejects hybrid-only tuning on a single-arm search", async () => {
  await rejects({ semantic: "hello", candidateLimit: 20 });
  await rejects({ fulltext: "hello", k: 40 });
  await rejects({ semantic: "hello", fulltextWeight: 0.5 });
});

test("rejects cursors and order on a ranked search", async () => {
  await rejects({ fulltext: "hello", order: "asc" });
  await rejects({
    semantic: "hello",
    after: "019ce89d-f8b4-7000-8000-000000000001",
  });
  await rejects({
    vector: [1, 0, 0, 0],
    before: "019ce89d-f8b4-7000-8000-000000000001",
  });
});

test("uuid and timestamp errors say what format is expected", async () => {
  await assert.rejects(
    () =>
      fakeIndex().search({
        after: "8f14e45f-ceea-4e7a-8b6c-1d2e3f4a5b6c",
      } as never),
    /after: expected a UUIDv7/,
  );
  await assert.rejects(
    () =>
      fakeIndex().search({
        filter: { temporalBefore: "2026-01-02T03:04:05" },
      } as never),
    /filter\.temporalBefore: expected an ISO 8601 timestamp with a UTC offset or Z/,
  );
});

test("rejects supplying both after and before", async () => {
  await rejects({
    after: "019ce89d-f8b4-7000-8000-000000000001",
    before: "019ce89d-f8b4-7000-8000-000000000002",
  });
});

test("rejects an unknown filter key", async () => {
  await rejects({ filter: { bogus: "x" } });
});

test("rejects a filter node with more than one key", async () => {
  await rejects({ filter: { tree: "docs", regexp: "x" } });
});

async function filterError(
  filter: unknown,
): Promise<{ readonly message: string; readonly path: readonly unknown[] }> {
  try {
    await fakeIndex().search({ filter } as never);
  } catch (error) {
    assert.ok(error instanceof InvalidInputError);
    const [issue] = error.issues;
    assert.ok(issue);
    return { message: error.message, path: issue.path };
  }
  assert.fail("expected an InvalidInputError");
}

test("filter errors name the problem and its location", async () => {
  const unknownKey = await filterError({ page_title: "x" });
  assert.match(unknownKey.message, /unknown filter key "page_title"/);
  assert.match(unknownKey.message, /\{ meta: \{ "page_title": \.\.\. \} \}/);
  assert.deepEqual(unknownKey.path, ["filter"]);

  const twoKeys = await filterError({ tree: "docs", meta: { a: 1 } });
  assert.match(
    twoKeys.message,
    /exactly one key, but it has 2 \("tree", "meta"\)\. Combine conditions with \{ and/,
  );

  assert.match(
    (await filterError({})).message,
    /exactly one key, but it has none/,
  );
  assert.match((await filterError("docs")).message, /expected a filter object/);

  const nestedLeaf = await filterError({
    and: [{ tree: "docs" }, { or: [{ tree: "a" }, { tree: 5 }] }],
  });
  assert.deepEqual(nestedLeaf.path, ["filter", "and", 1, "or", 1, "tree"]);
  assert.match(
    nestedLeaf.message,
    /filter\.and\.1\.or\.1\.tree: .*expected string/,
  );

  const nestedKey = await filterError({ not: { bogus: 1 } });
  assert.deepEqual(nestedKey.path, ["filter", "not"]);
  assert.match(nestedKey.message, /filter\.not: unknown filter key "bogus"/);

  const badTimestamp = await filterError({ temporalBefore: "yesterday" });
  assert.deepEqual(badTimestamp.path, ["filter", "temporalBefore"]);
  assert.doesNotMatch(badTimestamp.message, /Invalid input$/);

  const emptyMeta = await filterError({ meta: {} });
  assert.match(
    emptyMeta.message,
    /filter\.meta: meta filter must not be an empty object/,
  );
});

test("rejects and/or with fewer than two children", async () => {
  await rejects({ filter: { and: [{ tree: "docs" }] } });
});

test("rejects filter nesting past the depth cap", async () => {
  let node: unknown = { tree: "docs" };
  for (let i = 0; i < 20; i++) {
    node = { not: node };
  }
  await rejects({ filter: node });
});

test("bounds pathological filters before schema parsing", async () => {
  // Deep enough to overflow Zod's recursive parser if it ran first; the guard
  // must turn it into the typed depth error, not a RangeError.
  let deep: unknown = { tree: "docs" };
  for (let i = 0; i < 50_000; i++) {
    deep = { not: deep };
  }
  await assert.rejects(
    () => fakeIndex().search({ filter: deep } as never),
    (error: unknown) => {
      assert.ok(error instanceof InvalidInputError);
      assert.match(error.message, /maximum depth of 16/);
      return true;
    },
  );

  // Wide rather than deep: the node cap.
  const wide = {
    and: Array.from({ length: 101 }, (_, i) => ({ tree: `t${i}` })),
  };
  await assert.rejects(
    () => fakeIndex().search({ filter: wide } as never),
    (error: unknown) => {
      assert.ok(error instanceof InvalidInputError);
      assert.match(error.message, /maximum of 100 nodes/);
      return true;
    },
  );

  // Exactly at the depth cap the guard is silent; the malformed leaf is then
  // reported by the schema, proving Zod still ran.
  let atCap: unknown = { bogus: 1 };
  for (let i = 0; i < 15; i++) {
    atCap = { not: atCap };
  }
  await assert.rejects(
    () => fakeIndex().search({ filter: atCap } as never),
    (error: unknown) => {
      assert.ok(error instanceof InvalidInputError);
      assert.doesNotMatch(error.message, /maximum depth/);
      return true;
    },
  );
});

test("rejects a regexp filter as the only criterion", async () => {
  await rejects({ filter: { regexp: "throttl" } });
});

test("rejects a regexp filter guarded only by an OR sibling", async () => {
  await rejects({
    filter: { or: [{ tree: "docs.api" }, { regexp: "throttl" }] },
  });
});

test("rejects a regexp filter under not in a filter-only search", async () => {
  await rejects({
    filter: { and: [{ tree: "docs" }, { not: { regexp: "throttl" } }] },
  });
});

test("rejects an inverted temporal range", async () => {
  await rejects({
    filter: {
      temporalWithin: ["2026-02-01T00:00:00Z", "2026-01-01T00:00:00Z"],
    },
  });
});

// Shaped like a postgres.js fragment; validation never executes it.
const on = Object.assign(Promise.resolve(), { strings: [""] });

async function rejectsJoin(join: unknown, pattern?: RegExp): Promise<void> {
  await assert.rejects(
    () => fakeIndex().searchWithJoin({}, join as never),
    (error) => {
      assert.ok(error instanceof InvalidInputError);
      if (pattern) {
        assert.match(error.message, pattern);
      }
      return true;
    },
  );
}

test("search does not take a join; searchWithJoin validates its options too", async () => {
  await rejects({ join: { table: "app.doc", on, columns: ["title"] } });
  await assert.rejects(
    () =>
      fakeIndex().searchWithJoin(
        { limit: 0 } as never,
        { table: "app.doc", on, columns: ["title"] } as never,
      ),
    InvalidInputError,
  );
});

test("rejects a join whose condition is not a postgres.js fragment", async () => {
  await rejectsJoin(
    { table: "app.doc", on: "joined.id = hit.name", columns: ["title"] },
    /join\.on: expected a postgres\.js fragment/,
  );
  await rejectsJoin({ table: "app.doc", columns: ["title"] });
  await rejectsJoin({ table: "", on, columns: ["title"] });
  await rejectsJoin(undefined);
});

test("a join requires columns that are named, unqualified, and unique", async () => {
  await rejectsJoin({ table: "app.doc", on });
  await rejectsJoin({ table: "app.doc", on, columns: [] });
  await rejectsJoin({ table: "app.doc", on, columns: [""] });
  await rejectsJoin({ table: "app.doc", on, columns: ["a", "a"] });
  await rejectsJoin(
    { table: "app.doc", on, columns: ["hit.content"] },
    /join\.columns\.0: expected a column name without a table qualifier/,
  );
});

test("rejects a joined column named like a search result field", async () => {
  for (const column of [
    "id",
    "content",
    "meta",
    "tree",
    "temporal",
    "name",
    "has_embedding",
    "hasEmbedding",
    "version",
    "version_hash",
    "versionHash",
    "created_at",
    "createdAt",
    "updated_at",
    "updatedAt",
    "score",
  ]) {
    await rejectsJoin(
      { table: "app.doc", on, columns: ["title", column] },
      /join\.columns\.1: a joined column may not share a name with a search result field/,
    );
  }
});

test("an invalid join is rejected before the semantic text is embedded", async () => {
  // Records every use of the embedding model: a semantic search reaches it
  // only after validation, so an invalid join must leave it untouched.
  const used: PropertyKey[] = [];
  const embedding = new Proxy(
    {},
    {
      get(_target, key) {
        used.push(key);
        return () => Promise.reject(new Error("embedding model was used"));
      },
    },
  );
  const index = new Index({
    sql: (() => {
      throw new Error("sql should not be called for invalid input");
    }) as never,
    schema: "sgtest_validation",
    vectorType: "halfvec",
    dimensions: 4,
    vectorIndex: "hnsw",
    embedding: embedding as never,
    truncate: noTruncation,
  });
  await assert.rejects(
    () =>
      index.searchWithJoin({ semantic: "hello" }, {
        table: "app.doc",
        on,
        columns: ["id"],
      } as never),
    InvalidInputError,
  );
  assert.deepEqual(used, []);
});

test("a join selects at most 100 columns", async () => {
  const columns = (count: number) =>
    Array.from({ length: count }, (_, i) => `c${i}`);
  await rejectsJoin(
    { table: "app.doc", on, columns: columns(101) },
    /join\.columns: Too big: expected array to have <=100 items/,
  );
  // 100 columns pass validation and reach the (fake, throwing) sql.
  await assert.rejects(
    () =>
      fakeIndex().searchWithJoin({}, {
        table: "app.doc",
        on,
        columns: columns(100),
      } as never),
    /sql should not be called/,
  );
});

test("a join type is left or inner", async () => {
  for (const type of ["right", "full", "cross", ""]) {
    await rejectsJoin(
      { table: "app.doc", on, type, columns: ["title"] },
      /join\.type: Invalid option/,
    );
  }
});

test("a join rejects unknown keys", async () => {
  await rejectsJoin(
    { table: "app.doc", on, columns: ["title"], where: "true" },
    /join: Unrecognized key: "where"/,
  );
});

test("rejects a joined column named __proto__", async () => {
  await rejectsJoin(
    { table: "app.doc", on, columns: ["title", "__proto__"] },
    /join\.columns\.1: a joined column may not be named __proto__/,
  );
});
