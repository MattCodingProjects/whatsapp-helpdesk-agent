import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const source = readFileSync("src/index.ts", "utf8");

assert.equal(
  source.includes("process.env.WHATSAPP_APP_SECRET ?? ''"),
  false,
  "WhatsApp webhook verification must fail closed when WHATSAPP_APP_SECRET is unset",
);
