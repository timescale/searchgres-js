# Install searchgres.js

searchgres.js is published on npm as `searchgres`. The primary distribution is
the runtime-agnostic TypeScript library. Install it
with `postgres.js` and the AI SDK provider of your choice:

```bash
npm install searchgres postgres @ai-sdk/openai
```

`searchgres` is compiled ESM with type declarations. It has no native addon,
postinstall script, provider credentials, or Bun-only runtime dependency.

The [`postgres`](https://github.com/porsager/postgres) package is the database
driver. It is a peer dependency: you create the `sql` instance and pass it to
searchgres.js. searchgres.js supports postgres.js 3 (`^3.4.9`) and 4
(`^4.1.0`).

searchgres.js uses the provider-agnostic [`ai`](https://ai-sdk.dev) package
but no provider package; replace `@ai-sdk/openai` with Mistral, Google, another
AI SDK provider, or your own compatible embedding model.

Next, ensure your PostgreSQL environment meets the requirements below, then
follow [Get started](getting-started.md).

## Runtime support

- Node 22 or newer
- Bun 1.4 or newer

Published consumers use compiled JavaScript. Running the repository's `.ts`
examples directly with Node requires Node 22.18 or newer.

## PostgreSQL

searchgres.js targets **PostgreSQL 18 and 19** and requires three extensions:

| Extension | Provides | Minimum version |
| --- | --- | --- |
| [`pgvector`](https://github.com/pgvector/pgvector) | `vector` / `halfvec` columns and HNSW cosine indexes | 0.8.7 |
| [`pg_textsearch`](https://github.com/timescale/pg_textsearch) | BM25 index and ranking | 1.6.1 |
| `ltree` | Hierarchical tree paths (ships with PostgreSQL) | 1.3.0 |
| [`pg_vectorsearch`](https://github.com/timescale/pg_vectorsearch) *(optional)* | Experimental PRISM cosine indexes (required only when `vectorIndex.method === "prism"`) | 0.1.0 |

Two requirements are worth calling out up front:

- **`pg_textsearch` must be preloaded.** It uses a shared library configured
  before the server starts:

  ```conf
  shared_preload_libraries = 'pg_textsearch'
  ```

- **The extensions must live in `public`.** `ensureExtensions()` installs any
  missing required extension into `public` under a database-wide advisory lock.
  `createIndex()`, `migrateIndex()`, and `openIndex()` verify that all three are
  installed in `public`, throwing [`ExtensionError`](reference/errors.md) if one
  is missing or lives in another schema.

### Upgrading existing databases

The minimum extension versions apply to both PostgreSQL majors.
`ensureExtensions()` installs missing extensions but does not upgrade existing
ones. `createIndex()`, `openIndex()`, and `migrateIndex()` verify the installed
versions; upgrading a searchgres.js schema does not upgrade extensions. Arrange
extension upgrades with your database operator before using this release.

For pg_textsearch 1.4 to 1.6, rebuild indexes affected by older parallel-build
or VACUUM bugs. Indexes built before 1.5 also need a rebuild for complete
negative Boolean query results. The newer binary can change an index format
that older replicas or a rollback binary cannot read, even before the extension
SQL is updated. Upgrade all servers that use an index before a newer server
changes it. Read the [pg_textsearch 1.6.1 upgrade guide](https://github.com/timescale/pg_textsearch/blob/v1.6.1/UPGRADING.md),
including its version notes, before replacing the library or upgrading replicas.

A PostgreSQL major version change also requires a separate data migration plan.
searchgres.js schema migration does not perform a PostgreSQL major upgrade, and
support for such an upgrade is not claimed here. A Compose database volume
cannot be automatically upgraded by changing the image.

### Privileges

Call `ensureExtensions(sql)` (or run `CREATE EXTENSION` directly) with a role
allowed to install extensions in `public`. Once the extensions exist, the role
used with `createIndex()` only needs permission to create schemas and objects.

## Production PostgreSQL with Tiger Cloud

[Tiger Cloud](https://www.tigerdata.com/cloud) is a turnkey managed PostgreSQL
option for production searchgres.js workloads. Check the available PostgreSQL
and extension versions with your provider against the requirements above.

Create a Tiger Cloud service, copy its PostgreSQL connection string into your
application's `DATABASE_URL`, and use it with `postgres.js` normally:

```ts
const sql = postgres(process.env.DATABASE_URL, { ssl: "require" });
```

Then call `ensureExtensions(sql)` and `createIndex()` (or pre-install the
extensions in `public` with an administrative role before calling
`createIndex()`). Your application continues
to own its pool, index names, embedding provider, and worker deployment.

For production concerns beyond database provisioning, see
[Run in production](guides/production.md).

## Database-only setup with Docker

The repository includes a Dockerfile that defaults to PostgreSQL 18 with all
three extensions and the required preload configuration. Use it when you want to run
the core library against a local database while managing the application and
embedding provider yourself.

```bash
git clone https://github.com/timescale/searchgres-js.git
cd searchgres-js

docker build -t searchgres-postgres -f docker/Dockerfile.postgres docker/

docker run -d --name searchgres-postgres \
  --shm-size=1g \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  -p 127.0.0.1:5432:5432 \
  searchgres-postgres
```

Trust authentication is for local development only.

`--shm-size=1g` raises Docker's default 64 MB `/dev/shm`. PostgreSQL index
builds use shared memory up to `maintenance_work_mem`. A `prism` build fails
with `could not resize shared memory segment ... No space left on device` when
`/dev/shm` is not larger than `maintenance_work_mem`. Keep `/dev/shm` above
`maintenance_work_mem` in any container that runs index builds.

Verify extension availability:

```bash
psql postgres://postgres@127.0.0.1:5432/postgres -c \
  "select name, default_version from pg_available_extensions
   where name in ('vector','pg_textsearch','ltree') order by name;"
```

## You own the connection pool

searchgres.js never creates, closes, or persistently reconfigures a connection.
Create the pool, pass it to `createIndex()` and `openIndex()`, and close it when
your application shuts down:

```ts
import postgres from "postgres";

const sql = postgres(process.env.DATABASE_URL, { max: 10 });

try {
  // Use sql with searchgres.js.
} finally {
  await sql.end();
}
```

Separate pools can point at different databases, and several index handles can
share one pool. See [Create and manage indexes](guides/indexes.md).

## Try without writing an application

For a no-API-key evaluation, run the optional Compose stack:

```bash
git clone https://github.com/timescale/searchgres-js.git
cd searchgres-js
docker compose up --build
```

It includes PostgreSQL, Ollama, automatic model download, strict index
provisioning, and an embedding worker. This is an alternate evaluation path, not a
requirement for the core library. See
[Evaluate with Docker Compose](guides/docker-compose.md) for sample commands,
performance expectations, persistence, and its evaluation-only security
boundary.

## Reference binary

Releases include one compiled `searchgres` executable for direct PostgreSQL CLI
operations, embedding workers, and `searchgres mcp`. Install it with:

```bash
curl -fsSL https://raw.githubusercontent.com/timescale/searchgres-js/main/install.sh | sh
```

The installer detects Linux or macOS on amd64/arm64 (and Windows under a POSIX
shell), downloads matching GitHub release assets, and verifies individual
SHA-256 files before installing. The default destination is `~/.local/bin` when
`~/.local` exists, otherwise `~/bin`.

Override the destination or release tag on the receiving shell:

```bash
curl -fsSL https://raw.githubusercontent.com/timescale/searchgres-js/main/install.sh | \
  SEARCHGRES_INSTALL_DIR="$HOME/.local/bin" SEARCHGRES_VERSION=v0.5.0 sh
```

This binary is a maintained reference and evaluation tool over the same core,
not a required layer or co-equal product. See
[Reference implementations and evaluation tools](reference-applications.md) and
the [CLI guide](guides/cli.md) for configuration and security boundaries. It
holds database/provider credentials locally; no searchgres.js network service is
required.

Next: [Get started](getting-started.md).
