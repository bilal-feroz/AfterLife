import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LogEntry, RunningService } from "./kit/http.ts";
import {
  DEFAULT_BASE_PORT,
  DEFAULT_DATA_DIR,
  requireFetchableBasePort,
  SERVICE_NAMES,
  servicePort,
  startAllConfigFromEnv,
  startAllFromEnv,
  startAllServices,
  STARTERS,
  type ServiceStarter,
} from "./start-all.ts";

type Json = Record<string, unknown>;

async function serviceName(url: string): Promise<unknown> {
  return ((await (await fetch(`${url}/health`)).json()) as Json).service;
}

describe("start-all settings", () => {
  it("defaults to port 4100 and .afterlife/services", () => {
    assert.deepEqual(startAllConfigFromEnv({}), {
      basePort: DEFAULT_BASE_PORT,
      dataDir: DEFAULT_DATA_DIR,
    });
    assert.deepEqual(startAllConfigFromEnv({ SERVICES_BASE_PORT: "5000", SERVICES_DATA_DIR: "/d" }), {
      basePort: 5000,
      dataDir: "/d",
    });
  });

  it("puts services on consecutive ports, or on free ports from 0", () => {
    assert.deepEqual(
      SERVICE_NAMES.map((_name, index) => servicePort(4100, index)),
      [4100, 4101, 4102, 4103],
    );
    assert.equal(servicePort(0, 3), 0);
  });
});

describe("startAllServices", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-start-all-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("starts all four with their own databases and logs one line with their URLs", async () => {
    const logs: LogEntry[] = [];
    const dataDir = join(dir, "services");
    const services = await startAllFromEnv(
      { SERVICES_BASE_PORT: "0", SERVICES_DATA_DIR: dataDir },
      (entry) => logs.push(entry),
    );
    try {
      assert.deepEqual(logs, [{ event: "services_started", data_dir: dataDir, services: services.urls }]);
      assert.deepEqual(Object.keys(services.urls), [...SERVICE_NAMES]);
      for (const name of SERVICE_NAMES) {
        assert.equal(await serviceName(services.urls[name]), name);
        assert.ok(existsSync(join(dataDir, `${name}.db`)), name);
      }
    } finally {
      await services.close();
      await services.close();
    }
  });

  it("closes the services already started when one fails", async () => {
    const closed: string[] = [];
    const tracked =
      (name: string, starter: ServiceStarter): ServiceStarter =>
      async (options) => {
        const service = await starter(options);
        return {
          url: service.url,
          close: async () => {
            closed.push(name);
            await service.close();
          },
        };
      };
    const failing: ServiceStarter = async () => {
      throw new Error("shipping would not start");
    };
    await assert.rejects(
      startAllServices({ basePort: 0, dataDir: dir }, () => {}, {
        ...STARTERS,
        payments: tracked("payments", STARTERS.payments),
        inventory: tracked("inventory", STARTERS.inventory),
        shipping: failing,
      }),
      /shipping would not start/,
    );
    assert.deepEqual(closed.sort((a, b) => a.localeCompare(b)), ["inventory", "payments"]);
  });

  it("passes consecutive ports to the starters", async () => {
    const ports: number[] = [];
    const fake: ServiceStarter = async (options) => {
      ports.push(options.port);
      return { url: `http://127.0.0.1:${options.port}`, close: async () => {} } satisfies RunningService;
    };
    const services = await startAllServices({ basePort: 4200, dataDir: dir }, () => {}, {
      payments: fake,
      inventory: fake,
      shipping: fake,
      mail: fake,
    });
    assert.deepEqual(ports, [4200, 4201, 4202, 4203]);
    assert.equal(services.urls.mail, "http://127.0.0.1:4203");
    await services.close();
  });

  it("refuses a base port that puts a service on a port fetch refuses to connect to, before anything starts", async () => {
    assert.equal(requireFetchableBasePort(0), 0);
    assert.equal(requireFetchableBasePort(DEFAULT_BASE_PORT), DEFAULT_BASE_PORT);
    assert.throws(
      () => requireFetchableBasePort(10_078),
      /^RangeError: SERVICES_BASE_PORT 10078 puts the shipping service on port 10080, which fetch refuses to connect to \(a bad port in the Fetch standard\); choose another base port$/,
    );
    const started: number[] = [];
    const fake: ServiceStarter = async (options) => {
      started.push(options.port);
      return { url: `http://127.0.0.1:${options.port}`, close: async () => {} } satisfies RunningService;
    };
    const dataDir = join(dir, "services");
    await assert.rejects(
      startAllServices({ basePort: 5997, dataDir }, () => {}, { payments: fake, inventory: fake, shipping: fake, mail: fake }),
      /SERVICES_BASE_PORT 5997 puts the mail service on port 6000/,
    );
    assert.deepEqual(started, [], "no service started");
    assert.equal(existsSync(dataDir), false, "nothing was made");
  });
});

describe("node services/start-all.ts", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-start-all-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("starts all four and prints one JSON line with their URLs", async () => {
    const script = fileURLToPath(new URL("./start-all.ts", import.meta.url));
    const env: Record<string, string | undefined> = {
      ...process.env,
      SERVICES_BASE_PORT: "0",
      SERVICES_DATA_DIR: join(dir, "services"),
    };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [script], { env, stdio: ["ignore", "pipe", "inherit"] });
    const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
    try {
      const line = await new Promise<string>((resolveLine, rejectLine) => {
        let buffered = "";
        child.stdout.on("data", (chunk: Buffer) => {
          buffered += chunk.toString("utf8");
          const end = buffered.indexOf("\n");
          if (end >= 0) {
            resolveLine(buffered.slice(0, end));
          }
        });
        child.once("exit", (code) => rejectLine(new Error(`start-all exited early with ${code}`)));
      });
      const entry = JSON.parse(line) as { event: string; at: string; services: Record<string, string> };
      assert.equal(entry.event, "services_started");
      assert.equal(typeof entry.at, "string");
      assert.deepEqual(Object.keys(entry.services), [...SERVICE_NAMES]);
      for (const name of SERVICE_NAMES) {
        assert.equal(await serviceName(entry.services[name] as string), name);
      }
    } finally {
      child.kill();
      await exited;
    }
  });
});
