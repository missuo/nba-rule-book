import { Hono } from "hono";
import { cors } from "hono/cors";
import { renderHomePage } from "./site/html";
import { getSystemStatus, runQuery, streamQuery, type WorkerEnv } from "./lib/query-service";

const app = new Hono<{ Bindings: WorkerEnv }>();

app.use("/api/*", cors());

app.get("/", (c) => c.html(renderHomePage()));

app.get("/healthz", (c) => c.json({ status: "ok" }));

app.get("/api/system", async (c) => {
  const status = await getSystemStatus(c.env);
  return c.json(status);
});

app.post("/api/query", async (c) => {
  const body = await c.req.json().catch(() => null) as { question?: string } | null;
  if (!body?.question) {
    return c.json({ error: "invalid request body" }, 400);
  }

  try {
    const response = await runQuery(c.env, body.question);
    return c.json(response);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "query failed" }, 400);
  }
});

app.post("/api/query/stream", async (c) => {
  const body = await c.req.json().catch(() => null) as { question?: string } | null;
  if (!body?.question) {
    return c.json({ error: "invalid request body" }, 400);
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const emit = (event: string, payload: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      };

      try {
        await streamQuery(c.env, body.question!, emit);
      } catch (error) {
        emit("error", { message: error instanceof Error ? error.message : "stream failed" });
        emit("done", { ok: false });
      } finally {
        controller.close();
      }
    }
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    }
  });
});

app.get("/favicon.ico", async (c) => {
  const response = await c.env.ASSETS.fetch(new Request(new URL("/favicon.svg", c.req.url).toString()));
  return new Response(response.body, {
    status: response.status,
    headers: {
      "Content-Type": "image/svg+xml",
      "Cache-Control": "public, max-age=86400"
    }
  });
});

app.get("*", async (c) => {
  const assetResponse = await c.env.ASSETS.fetch(c.req.raw);
  if (assetResponse.status !== 404) {
    return assetResponse;
  }
  return c.text("Not Found", 404);
});

export default app;
