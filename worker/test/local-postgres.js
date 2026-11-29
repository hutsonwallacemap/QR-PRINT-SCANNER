// A throw-away Postgres on 127.0.0.1 (PGlite behind the Postgres wire protocol),
// used to run the Worker inside `wrangler dev` without touching the real database.
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

const port = Number(process.env.PGPORT || 5599);
const server = new PGLiteSocketServer({ db: await PGlite.create(), port, host: "127.0.0.1" });
await server.start();
console.log(`test postgres on 127.0.0.1:${port}`);
