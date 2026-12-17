import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type pg from "pg";
import type { AppConfig } from "./config.js";
import {
  legacyMaxotelMappings,
  maxotelSipPassword,
  maxotelSipUsername,
  validateManagedMaxotel
} from "./maxotel-config.js";
import { assertMaxotelAgent, maxotelEncrypt, withMaxotelConfiguration } from "./maxotel-extensions.js";

export async function assertMaxotelImportReady(pool: pg.Pool, config: AppConfig) {
  if (
    !config.MAXOTEL_ENABLED ||
    config.MAXOTEL_PROVISIONING !== "managed" ||
    !config.MAXOTEL_AGENT_EXTENSIONS
  )
    return;
  if (!(await pool.query("select 1 from maxotel_legacy_import")).rowCount)
    throw new Error("Import the legacy MaxoTel configuration before switching to managed provisioning");
}

export async function importLegacyMaxotel(pool: pg.Pool, config: AppConfig) {
  const count = async (db: pg.Pool | pg.PoolClient) =>
    (await db.query<{ extension_count: number }>("select extension_count from maxotel_legacy_import"))
      .rows[0];
  const previous = await count(pool);
  if (previous) return { imported: 0, alreadyImported: previous.extension_count };
  if (!config.MAXOTEL_ENABLED || config.MAXOTEL_PROVISIONING !== "legacy")
    throw new Error("Run the MaxoTel import in the enabled legacy deployment");
  validateManagedMaxotel(config);
  const mappings = legacyMaxotelMappings(config.MAXOTEL_AGENT_EXTENSIONS);
  if (!mappings.size) throw new Error("No legacy MaxoTel assignments to import");

  const credentials = new Map<string, { username: string; encrypted: string }>();
  const usernames = new Set<string>();
  const file = await open(
    config.MAXOTEL_CREDENTIALS_FILE,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 32_768)
      throw new Error("Use a private MaxoTel credentials file with mode 0600 or stricter");
    const text = await file.readFile("utf8");
    for (const [index, line] of text
      .replace(/\r?\n$/, "")
      .split(/\r?\n/)
      .entries()) {
      const match = /^(\d{1,12})\|([^|]+)\|(.*)$/.exec(line);
      const [, extension = "", username = "", password = ""] = match ?? [];
      if (
        !mappings.has(extension) ||
        credentials.has(extension) ||
        usernames.has(username) ||
        !maxotelSipUsername.test(username) ||
        !maxotelSipPassword.test(password)
      )
        throw new Error(`Invalid or unmatched MaxoTel credential row ${index + 1}`);
      usernames.add(username);
      credentials.set(extension, { username, encrypted: maxotelEncrypt(config, password) });
    }
  } finally {
    await file.close();
  }
  if (credentials.size !== mappings.size)
    throw new Error("Legacy MaxoTel assignments and credentials do not match");

  return withMaxotelConfiguration(pool, async (db) => {
    const replay = await count(db);
    if (replay) return { imported: 0, alreadyImported: replay.extension_count };
    if ((await db.query("select 1 from maxotel_extensions limit 1")).rowCount)
      throw new Error("Legacy import requires an empty managed MaxoTel configuration");
    for (const [extension, agentId] of mappings) {
      await assertMaxotelAgent(db, agentId);
      const { username, encrypted } = credentials.get(extension)!;
      await db.query(
        `with imported as (
           insert into maxotel_extensions(extension,agent_id,sip_username,sip_password_encrypted)
           values ($1,$2,$3,$4) returning id,extension,agent_id,revision
         )
         insert into maxotel_extension_audit(operation,extension_id,extension,agent_id,revision,result)
         select 'legacy_import',id,extension,agent_id,revision,'pending' from imported`,
        [extension, agentId, username, encrypted]
      );
    }
    await db.query("insert into maxotel_legacy_import(extension_count) values ($1)", [credentials.size]);
    return { imported: credentials.size, alreadyImported: 0 };
  });
}
