import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./with-postgres.ts", import.meta.url));

async function runWithFakeDocker(major: string | undefined, childExit = 0) {
  const directory = await mkdtemp(join(tmpdir(), "searchgres-postgres-test-"));
  const log = join(directory, "docker.log");
  const childEnv = join(directory, "child-env.json");
  try {
    const docker = join(directory, "docker");
    await writeFile(
      docker,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] === "port") console.log("127.0.0.1:45678");
`,
    );
    await chmod(docker, 0o755);
    const env = {
      ...process.env,
      PATH: `${directory}:${process.env.PATH ?? ""}`,
      FAKE_DOCKER_LOG: log,
      FAKE_CHILD_ENV: childEnv,
      TEST_DATABASE_URL: "postgresql://existing-database/keep-safe",
    };
    if (major === undefined) delete env.SEARCHGRES_TEST_PG_MAJOR;
    else env.SEARCHGRES_TEST_PG_MAJOR = major;
    const child = Bun.spawn(
      [
        process.execPath,
        script,
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(process.env.FAKE_CHILD_ENV, JSON.stringify({ url: process.env.TEST_DATABASE_URL, container: process.env.TEST_POSTGRES_CONTAINER })); process.exit(${childExit});`,
      ],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    const [status, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    const calls = (await Bun.file(log).exists())
      ? (await readFile(log, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[])
      : [];
    const environment = (await Bun.file(childEnv).exists())
      ? (JSON.parse(await readFile(childEnv, "utf8")) as {
          url: string;
          container: string;
        })
      : undefined;
    return { status, stderr, calls, environment };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test.each([
  [undefined, "18"],
  ["18", "18"],
  ["19", "19"],
])(
  "selects PostgreSQL %s and cleans up its own container",
  async (input, major) => {
    const { status, calls, environment } = await runWithFakeDocker(input);
    expect(status).toBe(0);
    const image = `searchgres-postgres-pg${major}`;
    expect(calls[0]).toEqual([
      "build",
      "--build-arg",
      `PG_MAJOR=${major}`,
      "-t",
      image,
      "-f",
      "docker/Dockerfile.postgres",
      "docker/",
    ]);
    expect(environment?.container).toMatch(/^searchgres-test-[\da-f-]+$/);
    expect(environment?.url).toBe(
      "postgresql://postgres@127.0.0.1:45678/postgres",
    );
    expect(calls[1]).toEqual([
      "run",
      "-d",
      "--name",
      environment?.container,
      "--shm-size=1g",
      "-e",
      "POSTGRES_HOST_AUTH_METHOD=trust",
      "-p",
      "127.0.0.1::5432",
      image,
    ]);
    expect(calls[2]).toEqual(["port", environment?.container, "5432/tcp"]);
    expect(calls[3]?.slice(0, 3)).toEqual([
      "exec",
      environment?.container,
      "psql",
    ]);
    expect(calls[4]).toEqual(["rm", "-f", environment?.container]);
    expect(calls).toHaveLength(5);
  },
);

test.each(["", "17", "20", " 18", "18.0"])(
  "rejects invalid PostgreSQL major %j before invoking Docker",
  async (major) => {
    const { status, stderr, calls } = await runWithFakeDocker(major);
    expect(status).not.toBe(0);
    expect(stderr).toContain("SEARCHGRES_TEST_PG_MAJOR must be 18 or 19");
    expect(calls).toEqual([]);
  },
);

test("propagates child failure and still removes the disposable container", async () => {
  const { status, calls, environment } = await runWithFakeDocker("19", 7);
  expect(status).toBe(7);
  expect(calls.at(-1)).toEqual(["rm", "-f", environment?.container]);
});
