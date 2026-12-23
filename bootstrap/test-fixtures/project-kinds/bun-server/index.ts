import { Hono } from "hono";

const app = new Hono();
app.get("/", (c) => c.text("sample bun-server works\n"));

export default { port: 4100, fetch: app.fetch };
