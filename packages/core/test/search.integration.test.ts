import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Sql } from "postgres";
import type { IndexConfig } from "../src/config.ts";
import { createIndex } from "../src/create-index.ts";
import { ensureExtensions } from "../src/db/extensions.ts";
import { InvalidInputError } from "../src/errors.ts";
import { type Index, openIndex } from "../src/open-index.ts";
import { truncateCharacters } from "../src/truncate.ts";
import { expectSqlState } from "./support/assert.ts";
import { connect, dropTestSchema, randomTestSchema } from "./support/db.ts";
import { mockEmbeddingModel } from "./support/embedding.ts";

let sql: Sql;

before(() => {
  sql = connect();
});

after(async () => {
  await sql.end();
});

async function withIndex(
  fn: (index: Index) => Promise<void>,
  options?: {
    embedding?: ReturnType<typeof mockEmbeddingModel>;
    config?: IndexConfig;
  },
): Promise<void> {
  const schema = randomTestSchema();
  try {
    if (options?.config?.vectorIndex?.method === "prism") {
      await ensureExtensions(sql, { vectorIndex: "prism" });
    }
    await createIndex(sql, schema, options?.config ?? { dimensions: 4 });
    const index = await openIndex(sql, schema, {
      embedding: options?.embedding ?? mockEmbeddingModel({}),
    });
    await fn(index);
  } finally {
    await dropTestSchema(sql, schema);
  }
}

const contents = (results: readonly { content: string }[]): string[] =>
  results.map((r) => r.content).sort();

function planUsesIndex(plan: unknown, indexName: string): boolean {
  if (Array.isArray(plan)) {
    return plan.some((node) => planUsesIndex(node, indexName));
  }
  if (plan !== null && typeof plan === "object") {
    const record = plan as Record<string, unknown>;
    if (record["Index Name"] === indexName) {
      return true;
    }
    return Object.values(record).some((value) =>
      planUsesIndex(value, indexName),
    );
  }
  return false;
}

test("filter-only search lists records by id with order and keyset paging", async () => {
  await withIndex(async (index) => {
    const [a, b, c] = await index.upsertMany([
      { content: "first", tree: "docs" },
      { content: "second", tree: "docs" },
      { content: "third", tree: "docs" },
    ]);

    const desc = await index.search({});
    assert.deepEqual(
      desc.map((r) => r.content),
      ["third", "second", "first"],
    );
    assert.ok(desc.every((r) => r.score === -1));

    const asc = await index.search({ order: "asc" });
    assert.deepEqual(
      asc.map((r) => r.content),
      ["first", "second", "third"],
    );

    const page = await index.search({ order: "asc", after: a?.id, limit: 1 });
    assert.deepEqual(
      page.map((r) => r.content),
      ["second"],
    );
    assert.equal(page[0]?.id, b?.id);

    const back = await index.search({ order: "asc", before: c?.id, limit: 1 });
    // before c, ascending, limit 1 → the smallest id (first)
    assert.equal(back[0]?.id, a?.id);
  });
});

test("boolean filters compose with and/or/not", async () => {
  await withIndex(async (index) => {
    await index.upsertMany([
      { content: "api runbook", tree: "docs.api", meta: { source: "runbook" } },
      { content: "api blog", tree: "docs.api", meta: { source: "blog" } },
      {
        content: "guide runbook",
        tree: "docs.guide",
        meta: { source: "runbook" },
      },
    ]);

    const and = await index.search({
      filter: { and: [{ tree: "docs.api" }, { meta: { source: "runbook" } }] },
    });
    assert.deepEqual(contents(and), ["api runbook"]);

    const or = await index.search({
      filter: { or: [{ tree: "docs.guide" }, { meta: { source: "blog" } }] },
    });
    assert.deepEqual(contents(or), ["api blog", "guide runbook"]);

    const not = await index.search({
      filter: {
        and: [{ tree: "docs.api" }, { not: { meta: { source: "blog" } } }],
      },
    });
    assert.deepEqual(contents(not), ["api runbook"]);
  });
});

test("each filter leaf type matches its records", async () => {
  await withIndex(async (index) => {
    await index.upsertMany([
      {
        content: "tokens rotate hourly",
        tree: "docs.api.auth",
        meta: { source: "runbook", version: 3 },
        temporal: ["2026-01-10T00:00:00Z", "2026-01-20T00:00:00Z"],
      },
      { content: "unrelated", tree: "blog.news" },
    ]);

    const cases: Array<[string, Parameters<Index["search"]>[0]]> = [
      ["tree", { filter: { tree: "docs.api" } }],
      ["lquery", { filter: { lquery: "docs.*" } }],
      ["ltxtquery", { filter: { ltxtquery: "auth" } }],
      ["meta", { filter: { meta: { source: "runbook" } } }],
      ["metaPredicate", { filter: { metaPredicate: "$.version >= 3" } }],
      [
        "temporalWithin",
        {
          filter: {
            temporalWithin: ["2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"],
          },
        },
      ],
      [
        "temporalOverlaps",
        {
          filter: {
            temporalOverlaps: ["2026-01-15T00:00:00Z", "2026-01-25T00:00:00Z"],
          },
        },
      ],
      [
        "temporalContains",
        { filter: { temporalContains: "2026-01-14T00:00:00Z" } },
      ],
      ["temporalAfter", { filter: { temporalAfter: "2026-01-05T00:00:00Z" } }],
      [
        "temporalBefore",
        { filter: { temporalBefore: "2026-01-25T00:00:00Z" } },
      ],
      [
        "regexp guarded",
        { filter: { and: [{ tree: "docs" }, { regexp: "rotate" }] } },
      ],
    ];

    for (const [label, options] of cases) {
      const results = await index.search(options);
      assert.deepEqual(
        contents(results),
        ["tokens rotate hourly"],
        `filter ${label} should match only the target`,
      );
    }
  });
});

test("keyword search returns only genuine positive BM25 matches", async () => {
  await withIndex(async (index) => {
    await index.upsertMany([
      { content: "dragonfruit smoothie", tree: "a" },
      { content: "fresh dragonfruit cake", tree: "b" },
      { content: "banana muffin", tree: "c" },
    ]);

    const hits = await index.search({ fulltext: "dragonfruit", limit: 10 });
    assert.deepEqual(contents(hits), [
      "dragonfruit smoothie",
      "fresh dragonfruit cake",
    ]);
    assert.ok(hits.every((r) => r.score > 0));

    const none = await index.search({ fulltext: "zzznotaword" });
    assert.deepEqual(none, []);
  });
});

test("semantic search with a precomputed vector ranks by cosine and honors threshold", async () => {
  await withIndex(async (index) => {
    await index.upsertMany([
      { content: "near", tree: "v", embedding: [1, 0, 0, 0] },
      { content: "mid", tree: "v", embedding: [1, 1, 0, 0] },
      { content: "far", tree: "v", embedding: [0, 1, 0, 0] },
      { content: "unembedded", tree: "v" },
    ]);

    const ranked = await index.search({ vector: [1, 0, 0, 0], limit: 10 });
    assert.deepEqual(
      ranked.map((r) => r.content),
      ["near", "mid", "far"],
    );
    const near = ranked.find((r) => r.content === "near");
    assert.ok(near && Math.abs(near.score - 1) < 1e-4);
    // null embeddings never participate in semantic retrieval
    assert.ok(!ranked.some((r) => r.content === "unembedded"));

    const thresholded = await index.search({
      vector: [1, 0, 0, 0],
      semanticThreshold: 0.5,
      limit: 10,
    });
    assert.deepEqual(
      thresholded.map((r) => r.content),
      ["near", "mid"],
    );
  });
});

test("semantic search enables strict-order iterative HNSW scanning", async () => {
  await withIndex(async (index) => {
    await index.upsert({
      content: "semantic target",
      tree: "docs",
      embedding: [1, 0, 0, 0],
    });

    await sql.begin(async (tx) => {
      await tx`set local hnsw.iterative_scan = off`;
      await tx`
        select id
        from ${tx(index.schema)}.search_records
          (_vec => ${"[1,0,0,0]"}::public.halfvec, _limit => 10)
      `;
      const [setting] = await tx<{ readonly value: string }[]>`
        select pg_catalog.current_setting('hnsw.iterative_scan') as value
      `;
      assert.equal(setting?.value, "strict_order");
    });
  });
});

test("hybrid search enables strict-order iterative HNSW scanning through its semantic arm", async () => {
  await withIndex(async (index) => {
    await index.upsert({
      content: "dragonfruit hybrid target",
      tree: "docs",
      embedding: [1, 0, 0, 0],
    });

    await sql.begin(async (tx) => {
      await tx`set local hnsw.iterative_scan = off`;
      await tx`
        select id
        from ${tx(index.schema)}.hybrid_search_records
          ( _fulltext => ${"dragonfruit"}
          , _vec => ${"[1,0,0,0]"}::public.halfvec
          , _limit => 10
          )
      `;
      const [setting] = await tx<{ readonly value: string }[]>`
        select pg_catalog.current_setting('hnsw.iterative_scan') as value
      `;
      assert.equal(setting?.value, "strict_order");
    });
  });
});

test("parameterized semantic and keyword query shapes retain HNSW and BM25 index plans", async () => {
  await withIndex(async (index) => {
    await index.upsertMany([
      {
        content: "dragonfruit semantic target",
        tree: "docs",
        embedding: [1, 0, 0, 0],
      },
      {
        content: "dragonfruit second target",
        tree: "docs",
        embedding: [0.9, 0.1, 0, 0],
      },
      {
        content: "unrelated",
        tree: "docs",
        embedding: [0, 1, 0, 0],
      },
    ]);

    await sql.begin(async (tx) => {
      // Small fixture tables naturally favor sequential scans. Disabling them
      // here verifies that the bound-parameter query shapes remain eligible for
      // the extension indexes rather than testing PostgreSQL's cost estimates.
      await tx`set local enable_seqscan = off`;

      const vectorPlan = await tx<{ readonly "QUERY PLAN": unknown }[]>`
        explain (format json)
        select m.id
        from ${tx(index.schema)}.record m
        where m.embedding is not null
        order by m.embedding operator(public.<=>) ${"[1,0,0,0]"}::public.halfvec, m.id
        limit 30
      `;
      assert.ok(
        planUsesIndex(
          vectorPlan[0]?.["QUERY PLAN"],
          "record_embedding_hnsw_idx",
        ),
        "expected the parameterized semantic query to use the HNSW index",
      );

      const bm25PlanName = `${index.schema}_bm25_plan`;
      await tx.unsafe(`
        prepare ${bm25PlanName} (public.bm25query) as
        select m.id
        from "${index.schema}".record m
        where (m.content operator(public.<@>) $1) < 0
        order by m.content operator(public.<@>) $1, m.id
        limit 30
      `);
      const keywordPlan = await tx<{ readonly "QUERY PLAN": unknown }[]>`
        explain (format json) execute ${tx(bm25PlanName)}(
          public.to_bm25query(
            'dragonfruit',
            ${tx.unsafe(`'${index.schema}.record_content_bm25_idx'`)}
          )
        )
      `;
      await tx`deallocate ${tx(bm25PlanName)}`;
      assert.ok(
        planUsesIndex(
          keywordPlan[0]?.["QUERY PLAN"],
          "record_content_bm25_idx",
        ),
        "expected the parameterized keyword query to use the BM25 index",
      );
    });
  });

  await withIndex(
    async (prismIndex) => {
      await prismIndex.upsertMany([
        {
          content: "dragonfruit semantic target",
          tree: "docs",
          embedding: [1, 0, 0, 0],
        },
        {
          content: "dragonfruit second target",
          tree: "docs",
          embedding: [0.9, 0.1, 0, 0],
        },
        {
          content: "unrelated",
          tree: "docs",
          embedding: [0, 1, 0, 0],
        },
      ]);

      const semanticHits = await prismIndex.search({
        vector: [1, 0, 0, 0],
        limit: 2,
      });
      assert.equal(semanticHits.length, 2);
      assert.equal(semanticHits[0]?.content, "dragonfruit semantic target");

      const filteredSemanticHits = await prismIndex.search({
        vector: [1, 0, 0, 0],
        filter: { tree: "docs" },
        semanticThreshold: 0.5,
        limit: 2,
      });
      assert.equal(filteredSemanticHits.length, 2);
      assert.equal(
        filteredSemanticHits[0]?.content,
        "dragonfruit semantic target",
      );

      const hybridHits = await prismIndex.search({
        fulltext: "dragonfruit",
        vector: [1, 0, 0, 0],
        limit: 2,
      });
      assert.equal(hybridHits.length, 2);
      assert.equal(hybridHits[0]?.content, "dragonfruit semantic target");

      await sql.begin(async (tx) => {
        await tx`set local enable_seqscan = off`;
        const prismPlan = await tx<{ readonly "QUERY PLAN": unknown }[]>`
          explain (format json)
          select m.id
          from ${tx(prismIndex.schema)}.record m
          where m.embedding is not null
          order by m.embedding operator(public.<=>) ${"[1,0,0,0]"}::public.halfvec, m.id
          limit 30
        `;
        assert.ok(
          planUsesIndex(
            prismPlan[0]?.["QUERY PLAN"],
            "record_embedding_prism_idx",
          ),
          "expected the parameterized semantic query to use the PRISM index",
        );
      });
    },
    { config: { dimensions: 4, vectorIndex: { method: "prism" } } },
  );
});

test("keyword search explicit limit overrides pg_textsearch.default_limit", async () => {
  await withIndex(async (index) => {
    await index.upsertMany(
      Array.from({ length: 6 }, (_, position) => ({
        content: `dragonfruit document ${position}`,
        tree: "docs",
      })),
    );

    await sql.begin(async (tx) => {
      await tx`set local pg_textsearch.default_limit = 1`;
      const hits = await tx<{ readonly id: string }[]>`
        select id
        from ${tx(index.schema)}.search_records
          (_fulltext => ${"dragonfruit"}, _limit => 5)
      `;
      assert.equal(hits.length, 5);
    });
  });
});

test("semantic search embeds the query with the index model and truncator", async () => {
  const embedding = mockEmbeddingModel({ find: [1, 0, 0, 0] });
  await withIndex(
    async (index) => {
      await index.upsertMany([
        { content: "target", tree: "v", embedding: [1, 0, 0, 0] },
        { content: "other", tree: "v", embedding: [0, 1, 0, 0] },
      ]);

      // truncateCharacters(4) clips "find me" → "find" before embedding.
      const withTruncator = await openIndex(sql, index.schema, {
        embedding,
        truncate: truncateCharacters(4),
      });
      const results = await withTruncator.search({ semantic: "find me" });

      assert.equal(results[0]?.content, "target");
      assert.deepEqual(embedding.calls, ["find"]);
    },
    { embedding },
  );
});

test("hybrid search fuses both arms with RRF and applies filters to both", async () => {
  await withIndex(async (index) => {
    await index.upsertMany([
      { content: "dragonfruit recipe", tree: "docs", embedding: [1, 0, 0, 0] },
      { content: "banana recipe", tree: "docs", embedding: [1, 0, 0, 0] },
      {
        content: "dragonfruit recipe elsewhere",
        tree: "blog",
        embedding: [1, 0, 0, 0],
      },
    ]);

    const hits = await index.search({
      fulltext: "dragonfruit",
      vector: [1, 0, 0, 0],
      filter: { tree: "docs" },
      limit: 10,
    });
    // filtered to docs; the row matching both arms ranks first.
    assert.equal(hits[0]?.content, "dragonfruit recipe");
    assert.ok(!hits.some((r) => r.tree === "blog"));
    assert.ok(hits.every((r) => r.score > 0));
  });
});

test("a regexp filter cannot be the sole criterion", async () => {
  await withIndex(async (index) => {
    await index.upsertMany([{ content: "throttled", tree: "docs" }]);
    await assert.rejects(
      () => index.search({ filter: { regexp: "throttl" } }),
      InvalidInputError,
    );
  });
});

test("malformed patterns raise InvalidInputError, not a raw PostgresError", async () => {
  await withIndex(async (index) => {
    await index.upsertMany([
      { content: "guarded", tree: "docs", meta: { k: 1 } },
    ]);

    const cases: readonly {
      readonly label: string;
      readonly options: Parameters<typeof index.search>[0];
      readonly sqlstate: string;
    }[] = [
      {
        label: "regexp",
        options: { filter: { and: [{ tree: "docs" }, { regexp: "(" }] } },
        sqlstate: "2201B",
      },
      {
        label: "lquery",
        options: { filter: { lquery: "docs.**{" } },
        sqlstate: "42601",
      },
      {
        label: "ltxtquery",
        options: { filter: { ltxtquery: "docs &" } },
        sqlstate: "42601",
      },
      {
        label: "metaPredicate",
        options: { filter: { metaPredicate: "$.k ==" } },
        sqlstate: "42601",
      },
    ];
    for (const { label, options, sqlstate } of cases) {
      await assert.rejects(
        () => index.search(options),
        (error: unknown) => {
          assert.ok(error instanceof InvalidInputError, label);
          assert.equal(error.code, "INVALID_INPUT", label);
          assert.match(error.message, /^Invalid search input: /, label);
          assert.equal(
            (error.cause as { code?: string } | undefined)?.code,
            sqlstate,
            label,
          );
          assert.equal(error.issues[0]?.code, sqlstate, label);
          return true;
        },
        label,
      );
    }

    // valid patterns of each kind still work, so the mapping is not over-eager
    assert.equal(
      (await index.search({ filter: { lquery: "docs.*" } })).length,
      1,
    );
    assert.equal(
      (await index.search({ filter: { ltxtquery: "docs" } })).length,
      1,
    );
    assert.equal(
      (await index.search({ filter: { metaPredicate: "$.k == 1" } })).length,
      1,
    );
    assert.equal(
      (
        await index.search({
          filter: { and: [{ tree: "docs" }, { regexp: "guard" }] },
        })
      ).length,
      1,
    );
  });
});

test("the search routines are callable directly from SQL", async () => {
  await withIndex(async (index) => {
    const schema = index.schema;
    await index.upsertMany([
      { content: "dragonfruit direct", tree: "docs", embedding: [1, 0, 0, 0] },
    ]);

    const keyword = await sql<{ content: string; score: number }[]>`
      select content, score
      from ${sql(schema)}.search_records(_fulltext => ${"dragonfruit"})
    `;
    assert.equal(keyword[0]?.content, "dragonfruit direct");

    const compiled = await sql<{ compile_filter: string }[]>`
      select ${sql(schema)}.compile_filter(${sql.json({ tree: "docs" })}::jsonb, '$1', 1) as compile_filter
    `;
    assert.match(compiled[0]?.compile_filter ?? "", /operator\(public\.@>\)/);

    // A direct filter-only call with an unguarded regexp is rejected too.
    await expectSqlState(
      () => sql`
        select *
        from ${sql(schema)}.search_records(_filter => ${sql.json({ regexp: "x" })}::jsonb)
      `,
      "22023",
    );
  });
});

test("searchFragment composes search hits into the caller's own query", async () => {
  const embedding = mockEmbeddingModel({ fruit: [1, 0, 0, 0] });
  await withIndex(
    async (index) => {
      const schema = sql(index.schema);
      await sql`
        create table ${schema}.app_doc
        ( key text primary key
        , title text not null
        , published boolean not null
        )
      `;
      await sql`
        insert into ${schema}.app_doc (key, title, published)
        values ('a', 'Dragonfruit guide', true)
             , ('b', 'Banana guide', true)
             , ('c', 'Blog post', false)
      `;
      const records = await index.upsertMany([
        {
          content: "dragonfruit recipe",
          tree: "docs",
          meta: { doc: "a" },
          embedding: [1, 0, 0, 0],
        },
        {
          content: "banana recipe",
          tree: "docs",
          meta: { doc: "b" },
          embedding: [0.9, 0.1, 0, 0],
        },
        {
          content: "dragonfruit recipe elsewhere",
          tree: "blog",
          meta: { doc: "c" },
          embedding: [0.8, 0.2, 0, 0],
        },
        // No application row.
        {
          content: "dragonfruit orphan",
          tree: "docs",
          meta: { doc: "missing" },
          embedding: [0, 0, 1, 0],
        },
      ]);

      // Nothing is fetched until the caller runs its query; the same fragment
      // can go into more than one.
      const keyword = await index.searchFragment({
        fulltext: "dragonfruit",
        filter: { tree: "docs" },
      });
      const inner = await sql<{ title: string; score: number }[]>`
        select doc.title, hit.score
        from ${keyword.hits} as hit
        join ${schema}.app_doc doc on doc.key = hit.meta->>'doc'
      `;
      assert.deepEqual(
        inner.map((r) => r.title),
        ["Dragonfruit guide"],
      );
      assert.ok((inner[0]?.score ?? 0) > 0);
      const left = await sql<{ content: string; title: string | null }[]>`
        select hit.content, doc.title
        from ${keyword.hits} as hit
        left join ${schema}.app_doc doc on doc.key = hit.meta->>'doc'
        order by hit.content
      `;
      assert.deepEqual(
        left.map((r) => [r.content, r.title]),
        [
          ["dragonfruit orphan", null],
          ["dragonfruit recipe", "Dragonfruit guide"],
        ],
      );

      // The routine's raw columns, in the driver's types.
      const [raw] = await sql`select * from ${keyword.hits} as hit limit 1`;
      assert.deepEqual(Object.keys(raw ?? {}).sort(), [
        "content",
        "created_at",
        "has_embedding",
        "id",
        "meta",
        "name",
        "score",
        "temporal",
        "tree",
        "updated_at",
        "version",
        "version_hash",
      ]);
      assert.ok(raw?.created_at instanceof Date);
      assert.equal(typeof raw?.has_embedding, "boolean");

      // Semantic text is embedded when the fragment is prepared; `with
      // ordinality` carries the ranking through a join and a caller filter.
      const semantic = await index.searchFragment({ semantic: "fruit" });
      assert.deepEqual(embedding.calls, ["fruit"]);
      const ranked = await sql<{ id: string; score: number; title: string }[]>`
        select hit.id, hit.score, doc.title
        from ${semantic.hits} with ordinality as hit
        join ${schema}.app_doc doc on doc.key = hit.meta->>'doc'
        where doc.published = ${true}
        order by hit.ordinality
      `;
      assert.deepEqual(
        ranked.map((r) => r.title),
        ["Dragonfruit guide", "Banana guide"],
      );
      assert.deepEqual(embedding.calls, ["fruit"]);

      // Hybrid: the fragment returns what search() returns, in the same order.
      const options = {
        fulltext: "dragonfruit",
        vector: [1, 0, 0, 0],
        filter: { tree: "docs" },
        limit: 10,
      } as const;
      const direct = await index.search(options);
      const hybrid = await index.searchFragment(options);
      const viaFragment = await sql<{ id: string; score: number }[]>`
        select hit.id, hit.score
        from ${hybrid.hits} with ordinality as hit
        order by hit.ordinality
      `;
      assert.deepEqual(
        viaFragment.map((r) => [r.id, r.score]),
        direct.map((r) => [r.id, r.score]),
      );

      // The search limit applies before the outer query's joins and filters.
      const limited = await index.searchFragment({ order: "asc", limit: 1 });
      const afterLimit = await sql<{ id: string }[]>`
        select hit.id
        from ${limited.hits} as hit
        join ${schema}.app_doc doc on doc.key = hit.meta->>'doc'
        where doc.key = 'b'
      `;
      assert.equal(afterLimit.length, 0);
      assert.equal(records.length, 4);

      // Filter-only listing; the caller's SQL errors reach the caller raw.
      const listed = await index.searchFragment({ filter: { tree: "blog" } });
      const blog = await sql<{ title: string; score: number }[]>`
        select doc.title, hit.score
        from ${listed.hits} as hit
        join ${schema}.app_doc doc on doc.key = hit.meta->>'doc'
      `;
      assert.deepEqual(
        blog.map((r) => [r.title, r.score]),
        [["Blog post", -1]],
      );
      await expectSqlState(
        () => sql`
          select hit.id
          from ${listed.hits} as hit
          join ${schema}.no_such_table doc on true
        `,
        "42P01",
      );

      // A pattern only PostgreSQL can validate: search() maps the failure to
      // InvalidInputError, while the fragment is prepared without error and
      // the caller's query gets the raw PostgreSQL error.
      const malformed = { filter: { lquery: "docs.**{" } } as const;
      await assert.rejects(() => index.search(malformed), InvalidInputError);
      const prepared = await index.searchFragment(malformed);
      await assert.rejects(
        () => sql`select hit.id from ${prepared.hits} as hit`,
        (error: unknown) => {
          assert.ok(!(error instanceof InvalidInputError));
          assert.equal((error as { name?: string }).name, "PostgresError");
          return true;
        },
      );
    },
    { embedding },
  );
});

test("a searchFragment from with(tx) runs inside the caller's transaction", async () => {
  await withIndex(async (index) => {
    const schema = sql(index.schema);
    await sql`create table ${schema}.app_doc (key text primary key, title text not null)`;

    await sql.begin(async (tx) => {
      const t = index.with(tx);
      await tx`insert into ${schema}.app_doc (key, title) values ('a', 'Uncommitted')`;
      await t.upsert({ content: "dragonfruit draft", meta: { doc: "a" } });

      const search = await t.searchFragment({ fulltext: "dragonfruit" });
      const rows = await tx<{ title: string }[]>`
        select doc.title
        from ${search.hits} as hit
        join ${schema}.app_doc doc on doc.key = hit.meta->>'doc'
      `;
      assert.deepEqual(
        rows.map((r) => r.title),
        ["Uncommitted"],
      );
    });
  });
});

// A chat-message source table keyed by (channel_id, ts), where ts is a
// microsecond timestamptz and the record keeps the source's own decimal epoch
// string as its name. The join has two columns, one of them through a
// function, and must tell apart messages in the same millisecond and messages
// with the same timestamp in different channels.
test("a searchFragment joins records to a message table on channel and microsecond timestamp", async () => {
  await withIndex(async (index) => {
    const schema = sql(index.schema);
    const message = sql(`${index.schema}.message`);
    await sql`
      create function ${schema}.to_timestamptz(_ts text) returns timestamptz
      language sql immutable strict
      return (_ts::numeric * interval '1s' + 'epoch'::timestamptz)
    `;
    await sql`
      create table ${message}
      ( ts timestamptz not null
      , channel_id text not null
      , text text
      , user_id text
      , thread_ts timestamptz
      , reactions jsonb
      )
    `;
    await sql`create unique index on ${message} (channel_id, ts desc)`;

    const messages = [
      // same channel, same millisecond, different microsecond
      {
        channel: "C01ABCDEF",
        ts: "1759436899.929729",
        user: "U1",
        thread: null,
      },
      {
        channel: "C01ABCDEF",
        ts: "1759436899.929730",
        user: "U2",
        thread: null,
      },
      // same timestamp as the first, different channel
      {
        channel: "C02GHIJKL",
        ts: "1759436899.929729",
        user: "U3",
        thread: null,
      },
      // a thread reply
      {
        channel: "C01ABCDEF",
        ts: "1759437000.000100",
        user: "U1",
        thread: "1759436899.929729",
      },
    ].map((m) => ({ ...m, text: `dragonfruit ${m.channel} ${m.ts}` }));

    for (const m of messages) {
      await sql`
        insert into ${message} (ts, channel_id, text, user_id, thread_ts, reactions)
        values
        ( ${schema}.to_timestamptz(${m.ts})
        , ${m.channel}
        , ${m.text}
        , ${m.user}
        , ${schema}.to_timestamptz(${m.thread})
        , '[{"name": "tada", "count": 2}]'::jsonb
        )
      `;
    }
    await index.upsertMany(
      messages.map((m) => ({
        content: m.text,
        tree: `slack.${m.channel}`,
        name: m.ts,
        meta: { channel_id: m.channel, user_id: m.user, thread_ts: m.thread },
        embedding: [1, 0, 0, 0],
      })),
    );
    // A record whose message row is gone.
    await index.upsert({
      content: "dragonfruit deleted message",
      tree: "slack.C01ABCDEF",
      name: "1759430000.000001",
      meta: { channel_id: "C01ABCDEF" },
      embedding: [1, 0, 0, 0],
    });

    interface Row {
      tree: string;
      name: string;
      text: string | null;
      channel_id: string | null;
      user_id: string | null;
      ts_text: string | null;
      thread_ts: Date | null;
      reactions: { name: string; count: number }[] | null;
    }
    const conditions = {
      // channel from meta
      meta: sql`
        m.channel_id = hit.meta->>'channel_id'
        and m.ts = ${schema}.to_timestamptz(hit.name)
      `,
      // channel from the last label of the tree
      tree: sql`
        m.channel_id = public.subpath(hit.tree, -1)::text
        and m.ts = ${schema}.to_timestamptz(hit.name)
      `,
    };

    for (const [label, on] of Object.entries(conditions)) {
      const search = await index.searchFragment({
        fulltext: "dragonfruit",
        vector: [1, 0, 0, 0],
        limit: 10,
      });
      const rows = await sql<Row[]>`
        select hit.tree::text as tree, hit.name, m.text, m.channel_id,
               m.user_id, m.ts::text as ts_text, m.thread_ts, m.reactions
        from ${search.hits} with ordinality as hit
        left join ${message} m on ${on}
        order by hit.ordinality
      `;

      // One row per record: the composite key never matches a second message.
      assert.equal(rows.length, 5, label);
      for (const m of messages) {
        const row = rows.find(
          (r) => r.tree === `slack.${m.channel}` && r.name === m.ts,
        );
        assert.equal(row?.text, m.text, label);
        assert.equal(row?.channel_id, m.channel, label);
        assert.equal(row?.user_id, m.user, label);
        // The joined row is the one with the same microseconds.
        assert.ok(
          row?.ts_text?.includes(`.${m.ts.split(".")[1]?.replace(/0+$/, "")}`),
          `${label}: ${row?.ts_text}`,
        );
        assert.equal(row?.thread_ts === null, m.thread === null, label);
        assert.deepEqual(row?.reactions, [{ name: "tada", count: 2 }]);
      }
      const orphan = rows.find((r) => r.name === "1759430000.000001");
      assert.ok(orphan, label);
      assert.equal(orphan.text, null, label);

      // Scoped to one channel, inner join: only that channel's live messages.
      const scoped = await index.searchFragment({
        fulltext: "dragonfruit",
        filter: { tree: "slack.C01ABCDEF" },
      });
      const live = await sql<{ channel_id: string }[]>`
        select m.channel_id
        from ${scoped.hits} as hit
        join ${message} m on ${on}
      `;
      assert.equal(live.length, 3, label);
      assert.ok(live.every((r) => r.channel_id === "C01ABCDEF"));
    }

    // The join reaches the message table through its unique index.
    const search = await index.searchFragment({ fulltext: "dragonfruit" });
    await sql.begin(async (tx) => {
      await tx`set local enable_seqscan = off`;
      const plan = await tx<{ "QUERY PLAN": unknown }[]>`
        explain (format json)
        select hit.id, m.text
        from ${search.hits} with ordinality as hit
        left join ${message} m on ${conditions.meta}
        order by hit.ordinality
      `;
      assert.ok(
        planUsesIndex(plan[0]?.["QUERY PLAN"], "message_channel_id_ts_idx"),
        "join did not use the (channel_id, ts) index",
      );
    });
  });
});
