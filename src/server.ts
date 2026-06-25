import { createAppServer } from "./app-server.ts";

const PORT = Number(process.env.PORT ?? "3301");
const HOST = process.env.HOST ?? "127.0.0.1";
const app = createAppServer();

async function shutdown(exitCode = 0) {
  await app.close();
  process.exit(exitCode);
}

app.server.listen(PORT, HOST, () => {
  console.log(`pgRDF console listening on http://${HOST}:${PORT}`);
});

process.on("SIGINT", () => {
  void shutdown(0);
});

process.on("SIGTERM", () => {
  void shutdown(0);
});
