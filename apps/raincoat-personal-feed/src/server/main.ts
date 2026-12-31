import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { networkInterfaces } from "node:os";
import { FeedDB, appRoot } from "../db/index.js";
import { createAppServer } from "./index.js";
const env = resolve(appRoot, ".env");
if (existsSync(env)) process.loadEnvFile(env);
const db = new FeedDB(),
  port = Number(process.env.PFEED_PORT ?? 3737),
  host = process.env.PFEED_HOST ?? "0.0.0.0";
const server = createAppServer({
  db,
  staticDir: resolve(appRoot, "web/dist"),
  accessToken: process.env.PFEED_ACCESS_TOKEN,
});
server.listen(port, host, () => {
  console.log(`Raincoat Feed: http://localhost:${port}`);
  for (const entries of Object.values(networkInterfaces()))
    for (const address of entries ?? [])
      if (address.family === "IPv4" && !address.internal)
        console.log(`手机访问: http://${address.address}:${port}`);
});
server.on("error", (e) => {
  console.error(e.message);
  db.close();
  process.exitCode = 1;
});
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  try {
    await server.shutdown();
  } finally {
    db.close();
  }
}
process.on("SIGINT", () => {
  void stop();
});
process.on("SIGTERM", () => {
  void stop();
});
