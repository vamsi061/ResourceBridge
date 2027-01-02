import { Workspace } from "./state";
import { Failure, errMessage, portAvailable } from "./core/util";
import { TokenVault } from "./core/downloads";
import indexHtml from "./ui/index.html" with { type: "text" };
import css from "./ui/style.css" with { type: "text" };
import js from "./ui/app.js" with { type: "text" };

const ws = new Workspace();

function need<T>(v: T | undefined | null, message: string): T {
  if (v == null) throw new Failure(message);
  return v;
}

async function handleAction(type: string, p: any): Promise<any> {
  switch (type) {
    case "refresh":
      ws.refresh();
      return {};
    case "clearNotice":
      ws.notice = "";
      return {};
    case "parseSsh":
      return { worker: ws.parseCommand(String(p.command ?? "")) };
    case "saveWorker":
      ws.saveWorker(need(p.worker, "Missing worker."));
      return {};
    case "connectWorker":
      ws.connect(p);
      return {};
    case "removeWorker":
      ws.removeWorker(String(p.id));
      return {};
    case "scanLan":
      ws.scanLan(Number(p.port) || 50052);
      return {};
    case "addLan":
      ws.addLan(p);
      return {};
    case "removeLan":
      ws.removeLan(String(p.id));
      return {};
    case "setLanEnabled":
      ws.setLanEnabled(String(p.id), !!p.enabled);
      return {};
    case "setWorkerEnabled":
      ws.setWorkerEnabled(String(p.id), !!p.enabled);
      return {};
    case "probe":
      ws.probe(String(p.id));
      return {};
    case "testSpeed":
      await ws.testLink(String(p.id));
      return {};
    case "forward":
      ws.forward(String(p.id), !!p.start);
      return {};
    case "disconnect":
      ws.disconnect(String(p.id));
      return {};
    case "discover":
      ws.discover();
      return {};
    case "attachExternal":
      ws.attachExternal(Number(p.port));
      return {};
    case "detachExternal":
      ws.detachExternal();
      return {};
    case "setExcluded":
      ws.setExcluded(String(p.id), !!p.on);
      return {};
    case "saveGroup":
      ws.saveGroup(String(p.name ?? ""));
      return {};
    case "loadGroup":
      ws.loadGroup(String(p.name));
      return {};
    case "setPlan":
      ws.setPlan(p.plan ?? {});
      return {};
    case "setPrefs":
      ws.setPrefs(p.patch ?? {});
      return {};
    case "installLlama":
      ws.installLlama(true);
      return {};
    case "browseLlama":
      await ws.chooseLlamaFolder();
      return {};
    case "scanStorage":
      ws.scanStorage();
      return {};
    case "copyFile":
      ws.copyFile(String(p.source ?? ""), String(p.target ?? ""));
      return {};
    case "pauseCopy":
      ws.pauseCopy();
      return {};
    case "selectModel":
      ws.selectModel(p.id == null ? null : String(p.id));
      return {};
    case "index":
      ws.index();
      return {};
    case "indexSSH":
      ws.indexSSH(String(p.workerId));
      return {};
    case "addFolder":
      ws.addFolder(String(p.path ?? ""));
      return {};
    case "removeFolder":
      ws.removeFolder(String(p.folder ?? ""));
      return {};
    case "reveal":
      ws.reveal(String(p.path ?? ""));
      return {};
    case "startServer":
      await ws.startServer();
      return {};
    case "stopServer":
      ws.stopServer();
      return {};
    case "send":
      ws.send(String(p.prompt ?? ""), !!p.benchmark).catch(() => {});
      return {};
    case "clearChat":
      ws.clearChat();
      return {};
    case "copyCli":
      return { command: ws.copyCliCommand() };
    case "lookup": {
      const token = p.useToken ? String(p.token ?? "").trim() || TokenVault.read() : null;
      const variants = await ws.lookup(p.source, String(p.query ?? ""), token);
      return { variants };
    }
    case "saveToken":
      TokenVault.save(String(p.token ?? ""));
      return {};
    case "forgetToken":
      TokenVault.forget();
      return {};
    case "addJob":
      ws.addJob(p.source, need(p.variant, "Missing variant."), need(p.target, "Choose a destination."), p.stage ?? null, !!p.authenticated);
      return {};
    case "cancelDownload":
      ws.cancelDownload(String(p.id), !!p.pause);
      return {};
    case "retryDownload":
      ws.retryDownload(String(p.id), !!p.verify);
      return {};
    case "refreshDownloads":
      ws.scanStorage();
      return {};
    default:
      throw new Failure("Unknown action: " + type);
  }
}

let port = Number(process.env.RB_PORT || 0);
if (!port) {
  for (let candidate = 47800; candidate < 47900; candidate++) {
    if (await portAvailable(candidate)) {
      port = candidate;
      break;
    }
  }
  if (!port) port = 47800;
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    try {
      // The UI is embedded in the executable. Never cache it, so an updated app shows at once.
      const noCache = { "Cache-Control": "no-store" };
      if (req.method === "GET" && url.pathname === "/") {
        return new Response(indexHtml, { headers: { "Content-Type": "text/html; charset=utf-8", ...noCache } });
      }
      if (req.method === "GET" && url.pathname === "/style.css") {
        return new Response(css, { headers: { "Content-Type": "text/css; charset=utf-8", ...noCache } });
      }
      if (req.method === "GET" && url.pathname === "/app.js") {
        return new Response(js, { headers: { "Content-Type": "text/javascript; charset=utf-8", ...noCache } });
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        return Response.json(ws.snapshot(), { headers: { "Cache-Control": "no-store" } });
      }
      if (req.method === "POST" && url.pathname === "/api/action") {
        const body: any = await req.json().catch(() => ({}));
        try {
          const extra = await handleAction(String(body.type ?? ""), body.payload ?? {});
          return Response.json({ ok: true, ...extra, state: ws.snapshot() });
        } catch (e) {
          return Response.json({ ok: false, error: errMessage(e), state: ws.snapshot() }, { status: 200 });
        }
      }
      return new Response("Not found", { status: 404 });
    } catch (e) {
      return Response.json({ ok: false, error: errMessage(e) }, { status: 500 });
    }
  },
});

await ws.start();
const address = `http://127.0.0.1:${server.port}`;
console.log(`ResourceBridge for Windows is running at ${address}`);
console.log("Press Ctrl+C to stop.");

if (!process.env.RB_NO_BROWSER) {
  try {
    Bun.spawn({ cmd: ["cmd.exe", "/c", "start", "", address], stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  } catch {}
}

function shutdown(): void {
  try {
    ws.stopAll();
  } catch {}
  try {
    server.stop(true);
  } catch {}
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("beforeExit", () => {
  try {
    ws.stopAll();
  } catch {}
});
