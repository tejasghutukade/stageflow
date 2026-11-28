import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type PosthogBatchBody = {
  api_key?: string;
  batch: Array<{
    event: string;
    properties: Record<string, unknown>;
    timestamp: string;
    distinct_id: string;
  }>;
};

export type PosthogBatchFixture = {
  url: string;
  bodies: PosthogBatchBody[];
  hang: boolean;
  setHang(value: boolean): void;
  close(): Promise<void>;
};

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

export async function startPosthogBatchFixture(): Promise<PosthogBatchFixture> {
  const bodies: PosthogBatchBody[] = [];
  let hang = false;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.statusCode = 405;
      res.end();
      return;
    }
    if (hang) return;
    const raw = await readBody(req);
    try {
      bodies.push(JSON.parse(raw) as PosthogBatchBody);
    } catch {
      res.statusCode = 400;
      res.end();
      return;
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end("{}");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/batch/`,
    bodies,
    get hang() {
      return hang;
    },
    setHang(value: boolean) {
      hang = value;
    },
    close: () => closeServer(server),
  };
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}