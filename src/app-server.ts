import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PgrdfConsoleService } from "./pgrdf-console.ts";
import { resolveUiVersion } from "./ui-version.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_ROOT = path.join(__dirname, "ui");

function sendJson(
  response: ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

function sendText(response: ServerResponse, statusCode: number, payload: string): void {
  response.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(payload);
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  const raw = Buffer.concat(chunks).toString("utf8");

  return raw ? JSON.parse(raw) : {};
}

function contentTypeFor(filePath: string): string {
  const extension = path.extname(filePath);

  switch (extension) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
    case ".jsx":
      return "text/javascript; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    default:
      return "application/octet-stream";
  }
}

async function serveStatic(requestPath: string, response: ServerResponse): Promise<void> {
  const targetPath = requestPath === "/" ? "/index.html" : requestPath;
  const resolvedPath = path.resolve(UI_ROOT, `.${targetPath}`);

  if (!resolvedPath.startsWith(UI_ROOT)) {
    sendText(response, 403, "forbidden");
    return;
  }

  try {
    const body = await readFile(resolvedPath);

    response.writeHead(200, {
      "Content-Type": contentTypeFor(resolvedPath),
      "Cache-Control": "no-store",
    });
    response.end(body);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      sendText(response, 404, "not found");
      return;
    }

    throw error;
  }
}

export function createAppServer() {
  const service = new PgrdfConsoleService();
  const uiVersionPromise = resolveUiVersion();

  const handleApi = async (
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void> => {
    if (request.method === "GET" && url.pathname === "/api/health") {
      sendJson(response, 200, { ok: true });
      return;
    }

    await service.bootstrap();

    if (request.method === "GET" && url.pathname === "/api/bootstrap") {
      const bootstrap = await service.getBootstrap();

      sendJson(response, 200, {
        ...bootstrap,
        conn: {
          ...bootstrap.conn,
          uiVersion: await uiVersionPromise,
        },
      });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/graphs") {
      sendJson(response, 200, { graphs: await service.listGraphs() });
      return;
    }

    if (request.method === "GET" && /^\/api\/graphs\/\d+$/.test(url.pathname)) {
      const graphId = Number(url.pathname.split("/").at(-1));
      const graph = await service.getGraph(graphId);

      if (!graph) {
        sendJson(response, 404, { error: "graph not found" });
        return;
      }

      sendJson(response, 200, graph);
      return;
    }

    if (request.method === "GET" && /^\/api\/graphs\/\d+\/catalog$/.test(url.pathname)) {
      const graphId = Number(url.pathname.split("/")[3]);
      const catalog = await service.getGraphCatalog(graphId);

      if (!catalog) {
        sendJson(response, 404, { error: "graph not found" });
        return;
      }

      sendJson(response, 200, catalog);
      return;
    }

    if (
      request.method === "GET" &&
      /^\/api\/graphs\/\d+\/elements\/(class|property|shape)$/.test(url.pathname)
    ) {
      const graphId = Number(url.pathname.split("/")[3]);
      const kind = url.pathname.split("/").at(-1) as "class" | "property" | "shape";
      const iri = url.searchParams.get("iri");

      if (!iri) {
        sendJson(response, 400, { error: "iri is required" });
        return;
      }

      const detail = await service.getElementDetail(graphId, kind, iri);

      if (!detail) {
        sendJson(response, 404, { error: "element not found" });
        return;
      }

      sendJson(response, 200, detail);
      return;
    }

    if (request.method === "POST" && /^\/api\/graphs\/\d+\/validate$/.test(url.pathname)) {
      const graphId = Number(url.pathname.split("/")[3]);
      const body = (await readJsonBody(request)) as {
        shapesGraphId?: unknown;
        mode?: unknown;
      };
      const shapesGraphId = Number(body.shapesGraphId);
      const mode = typeof body.mode === "string" ? body.mode : "native";

      if (!Number.isFinite(shapesGraphId)) {
        sendJson(response, 400, { error: "shapesGraphId is required" });
        return;
      }

      sendJson(response, 200, await service.validateGraph(graphId, shapesGraphId, mode));
      return;
    }

    if (request.method === "POST" && /^\/api\/graphs\/\d+\/materialize$/.test(url.pathname)) {
      const graphId = Number(url.pathname.split("/")[3]);
      const body = (await readJsonBody(request)) as { profile?: unknown };
      const profile = body.profile === "rdfs" ? "rdfs" : "owl-rl";

      sendJson(response, 200, await service.materializeGraph(graphId, profile));
      return;
    }

    if (request.method === "GET" && /^\/api\/graphs\/\d+\/references$/.test(url.pathname)) {
      const graphId = Number(url.pathname.split("/")[3]);
      const iri = url.searchParams.get("iri");

      if (!iri) {
        sendJson(response, 400, { error: "iri is required" });
        return;
      }

      sendJson(response, 200, await service.getReferences(graphId, iri));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/import/url") {
      const body = (await readJsonBody(request)) as {
        url?: unknown;
        label?: unknown;
      };
      const sourceUrl = typeof body.url === "string" ? body.url.trim() : "";
      const label = typeof body.label === "string" ? body.label.trim() : "";

      if (!sourceUrl) {
        sendJson(response, 400, { error: "url is required" });
        return;
      }

      if (!label) {
        sendJson(response, 400, { error: "label is required" });
        return;
      }

      sendJson(response, 200, await service.importUrl(sourceUrl, label));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/runtime-stats") {
      sendJson(response, 200, await service.getRuntimeStats());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/query") {
      const body = (await readJsonBody(request)) as { sparql?: unknown };
      const sparql = typeof body.sparql === "string" ? body.sparql.trim() : "";

      if (!sparql) {
        sendJson(response, 400, { error: "sparql is required" });
        return;
      }

      const startedAt = Date.now();
      const result = await service.runQuery(sparql);
      sendJson(response, 200, {
        ...result,
        ms: Date.now() - startedAt,
      });
      return;
    }

    sendJson(response, 404, { error: "not found" });
  };

  const server = createServer(async (request, response) => {
    try {
      const host = request.headers.host ?? "127.0.0.1";
      const url = new URL(request.url ?? "/", `http://${host}`);

      if (url.pathname.startsWith("/api/")) {
        await handleApi(request, response, url);
        return;
      }

      await serveStatic(url.pathname, response);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, 500, { error: message });
    }
  });

  return {
    server,
    close: async (): Promise<void> => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await service.close();
    },
  };
}
