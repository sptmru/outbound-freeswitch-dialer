import { loadConfig } from "./config.js";
import { createPool } from "./db.js";
import { importLegacyMaxotel } from "./maxotel-legacy-import.js";
import { MaxotelError } from "./maxotel-extensions.js";

try {
  const config = loadConfig();
  const pool = createPool(config);
  try {
    const result = await importLegacyMaxotel(pool, config);
    console.log(JSON.stringify(result));
  } finally {
    await pool.end();
  }
} catch (error) {
  const message = error instanceof Error ? error.message : "";
  const safe =
    /^(?:Invalid or unmatched MaxoTel credential row \d+|Use a private MaxoTel credentials file with mode 0600 or stricter|Legacy MaxoTel assignments and credentials do not match|Legacy import requires an empty managed MaxoTel configuration|Run the MaxoTel import in the enabled legacy deployment|No legacy MaxoTel assignments to import|Invalid MAXOTEL_AGENT_EXTENSIONS|Invalid MAXOTEL_SIP_PROXY for managed MaxoTel|Managed MaxoTel requires SIP_SECRET_ENCRYPTION_KEY)$/.test(
      message
    );
  console.error(
    safe || error instanceof MaxotelError
      ? message
      : "MaxoTel import failed. Check migrations, configuration and credentials file access."
  );
  process.exitCode = 1;
}
