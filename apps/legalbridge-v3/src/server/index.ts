import { createApp } from "./app.js";
import { awsStartupCheck } from "./aws-startup.js";
import { config } from "./config.js";

const startup = awsStartupCheck(config);
for (const warning of startup.warnings) console.warn(`[startup] ${warning}`);
if (startup.errors.length) throw new Error(`起動を止めました：${startup.errors.join(" / ")}`);

createApp().listen(config.port, () => {
  console.log(`LegalBridge V3 listening on :${config.port} (schema=${config.databaseSchema})`);
});
