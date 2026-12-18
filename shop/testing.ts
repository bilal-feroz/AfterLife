// A test fixture for the shop: the four real services on free ports, each with
// its own database in a fresh temp folder, the shop database next to them, and
// clients for every service.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { startAllServices, type AllServices, type ServiceUrls } from "../services/start-all.ts";
import { createServiceClients, type ServiceClients } from "./clients.ts";
import { openShopDb } from "./db.ts";

export type ShopFixture = {
  /** The temp folder holding every database. */
  dir: string;
  dbPath: string;
  db: DatabaseSync;
  urls: ServiceUrls;
  clients: ServiceClients;
  /** Close the shop database and every service, then delete the folder. Calling it again is harmless. */
  close(): Promise<void>;
};

async function closeFixture(dir: string, db: DatabaseSync, services: AllServices): Promise<void> {
  db.close();
  await services.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

/** Start every service quietly and open a fresh shop database. */
export async function startShopFixture(): Promise<ShopFixture> {
  const dir = mkdtempSync(join(tmpdir(), "afterlife-shop-"));
  const services = await startAllServices({ basePort: 0, dataDir: join(dir, "services") }, () => {});
  const dbPath = join(dir, "shop.db");
  const db = openShopDb(dbPath);
  let closing: Promise<void> | undefined;
  return {
    dir,
    dbPath,
    db,
    urls: services.urls,
    clients: createServiceClients(services.urls),
    close: () => (closing ??= closeFixture(dir, db, services)),
  };
}
