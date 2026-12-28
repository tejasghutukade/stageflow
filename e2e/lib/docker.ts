import { run } from "./proc.js";

export const CONTAINER_PROJECT_ROOT = "/opt/stageflow/e2e-project";
export const IMAGE = "stageflow:e2e";

/** Secrets are passed by name only, so their values never appear in a process argument list. */
export function buildRunArgs(input: {
  name: string;
  volume: string;
  image: string;
  secretEnvNames: string[];
  env: Record<string, string>;
}): string[] {
  return [
    "create",
    "--name",
    input.name,
    "-p",
    "127.0.0.1:0:3847",
    "-v",
    `${input.volume}:/data`,
    ...input.secretEnvNames.flatMap((name) => ["-e", name]),
    ...Object.entries(input.env).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
    input.image,
    "sf",
    "ui",
  ];
}

export async function docker(args: string[], options: Parameters<typeof run>[2] = {}): Promise<string> {
  const result = await run("docker", args, options);
  if (result.code !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr.trim().slice(-2000)}`);
  return result.stdout.trim();
}

/** Each fresh /data volume copies the eval engine out of the image, and boot starts three. */
export const MIN_FREE_GB = 8;

export function freeGbFromDf(output: string): number {
  const columns = output.trim().split("\n").at(-1)!.split(/\s+/);
  return Number(columns[3]) / 1024 / 1024;
}

export async function assertDiskSpace(image: string): Promise<void> {
  const free = freeGbFromDf(await docker(["run", "--rm", "--entrypoint", "df", image, "-Pk", "/"]));
  if (free < MIN_FREE_GB) {
    throw new Error(
      `Docker has ${free.toFixed(1)} GB free and this run needs ${MIN_FREE_GB} GB. ` +
        "See `docker system df`; `docker builder prune` reclaims build cache.",
    );
  }
}

export class Container {
  url = "";

  constructor(
    readonly name: string,
    readonly volume: string,
  ) {}

  async start(args: string[], env: NodeJS.ProcessEnv, projectDir: string): Promise<void> {
    await docker(["volume", "create", this.volume]);
    await docker(args, { env });
    await this.copyProject(projectDir);
    await docker(["start", this.name]);
    await this.waitReady();
  }

  /** Copied, not mounted: a Docker Desktop mount can serve a rewritten file at its old size. */
  async copyProject(projectDir: string): Promise<void> {
    await docker(["cp", `${projectDir}/.`, `${this.name}:${CONTAINER_PROJECT_ROOT}`]);
  }

  /** The published port is ephemeral, so it changes on restart. */
  async waitReady(timeoutMs = 120_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const mapped = await docker(["port", this.name, "3847/tcp"]);
        this.url = `http://127.0.0.1:${mapped.split("\n")[0]!.split(":").pop()}`;
        const res = await fetch(`${this.url}/readyz`, { signal: AbortSignal.timeout(5000) });
        if (res.ok) return;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`Host did not become ready:\n${await this.logs(60)}`);
  }

  async restart(): Promise<void> {
    await docker(["restart", this.name]);
    await this.waitReady();
  }

  exec(command: string[], options: { workdir?: string } = {}) {
    const workdir = options.workdir ? ["-w", options.workdir] : [];
    return run("docker", ["exec", ...workdir, this.name, ...command], { timeoutMs: 120_000 });
  }

  async logs(tail = 2000): Promise<string> {
    const result = await run("docker", ["logs", "--tail", String(tail), this.name]);
    return `${result.stdout}${result.stderr}`;
  }

  async remove(): Promise<void> {
    await run("docker", ["rm", "-f", this.name]);
    await run("docker", ["volume", "rm", "-f", this.volume]);
  }
}
