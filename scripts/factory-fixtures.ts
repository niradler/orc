import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ChannelService } from "../packages/channels/src/service.js";
import { ChannelConnectionSchema } from "../packages/core/src/channels.js";
import { ChannelStore } from "../packages/db/src/channels.js";
import { getSqlite } from "../packages/db/src/client.js";

export function demoChannel(project: string) {
  const db = getSqlite();
  const scope = db
    .query<{ scope: string }, [string]>(
      "SELECT scope FROM projects WHERE id=? AND name='expiry-lab'",
    )
    .get(project)?.scope;
  if (
    !scope ||
    basename(scope) !== "expiry" ||
    dirname(dirname(scope)) !== resolve(tmpdir()) ||
    !/^orc-demo-factory-[a-z0-9]{6}$/i.test(basename(dirname(scope))) ||
    process.env.ORC_DB_PATH !== join(dirname(scope), "demo.db") ||
    lstatSync(dirname(scope)).isSymbolicLink() ||
    lstatSync(scope).isSymbolicLink()
  )
    throw new Error("Isolated demo project required");
  const files = {
    "collect.ts": "console.log(JSON.stringify([21,42]))",
    "render.ts":
      'const {rows}=JSON.parse(await Bun.stdin.text()); console.log("Total "+JSON.parse(rows).reduce((a:number,b:number)=>a+b,0));',
    "p95.ts": `const samples:Record<string,number[]>={baseline:[85,90,100],candidate:[60,66,75],recovered:[67,70,76],slow:[110,114,128]};
const values=samples[process.argv[2]??""]??[];
if(values.length<3)console.log("insufficient samples");
else console.log("p95="+values.sort((a,b)=>a-b)[Math.ceil(.95*values.length)-1]);`,
  };
  for (const [file, body] of Object.entries(files)) {
    const path = join(scope, file);
    if (!existsSync(path)) writeFileSync(path, body, { flag: "wx" });
    else if (lstatSync(path).isSymbolicLink() || readFileSync(path, "utf8") !== body)
      throw new Error(`Refusing to replace edited fixture ${file}`);
  }
  for (const id of ["collect", "render"])
    db.query(
      "INSERT OR IGNORE INTO jobs(id,name,command,trigger_type,project_id,enabled) VALUES(?,?,?,'manual',?,1)",
    ).run(id, id, `bun ${id}.ts`, project);
  const store = new ChannelStore(db);
  if (!store.connections().some((item) => item.id === "demo"))
    store.saveConnection(
      ChannelConnectionSchema.parse({
        id: "demo",
        name: "Local demo",
        provider: "telegram",
        enabled: true,
        targets: [{ id: "report", name: "Daily report", chat_id: "123", project_ids: [project] }],
      }),
    );
  return new ChannelService(store, () => ({
    identity: async () => ({ id: "offline", name: "Demo" }),
    send: async () => {
      console.log("Demo delivery accepted locally");
      return crypto.randomUUID();
    },
    edit: async () => {},
    start: async () => {},
    stop: async () => {},
  }));
}
