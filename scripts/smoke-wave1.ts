// AI chatbot/scripts/smoke-wave1.ts
//
// Operator smoke test for the Wave 1 agent actions. Requires a real
// Greyline agent connected to the running greyline-monitor server.
//
// Usage:
//   export GREYLINE_BASE_URL=http://localhost:3001
//   export ORCHESTRATOR_TOKEN=<...>
//   export SMOKE_CLIENT_ID=c-matt-laptop
//   npx tsx scripts/smoke-wave1.ts
//
// Destructive actions (empty_trash) prompt the operator before running. In
// non-interactive runs (piped stdin / CI), they are automatically skipped.

import 'dotenv/config';
import { GreylineClient, type GreylineAction } from '../src/greylineClient.js';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

interface SmokeStep {
  action: GreylineAction;
  args: Record<string, unknown>;
  destructive?: boolean;
  description: string;
}

// Order rationale: clear_app_cache runs BEFORE restart_app and targets a
// different app. restart_app relaunches its target, so a chained
// clear_app_cache on the same app would always fail with `app_running`.
// `firefox` is the cache-clear target because (a) it's in the registry,
// (b) it's typically not running on a dev Mac, (c) if its cache dir is
// missing the handler returns success idempotently.
const STEPS: SmokeStep[] = [
  { action: 'list_processes',         args: {},                   description: 'sanity check — read-only ps' },
  { action: 'disk_usage',             args: {},                   description: 'sanity check — read-only df' },
  { action: 'clear_app_cache',        args: { app: 'firefox' },   description: 'wipe Firefox cache (Firefox must not be running — pick a closed app)' },
  { action: 'restart_app',            args: { app: 'chrome' },    description: 'graceful Chrome restart' },
  { action: 'update_app',             args: { app: 'chrome' },    description: 'brew/winget upgrade Chrome if outdated' },
  { action: 'clear_system_caches',    args: {},                   description: 'wipe user caches >7d' },
  { action: 'reset_printing_system',  args: {},                   description: 'restart print spooler (privileged)' },
  { action: 'restart_audio',          args: {},                   description: 'restart audio service (privileged)' },
  { action: 'empty_trash',            args: {},                   description: 'empty user trash', destructive: true },
];

async function main() {
  const clientId = process.env.SMOKE_CLIENT_ID;
  if (!clientId) {
    console.error('SMOKE_CLIENT_ID is required (e.g. c-matt-laptop)');
    process.exit(1);
  }
  if (!process.env.ORCHESTRATOR_TOKEN || !process.env.GREYLINE_BASE_URL) {
    console.error('ORCHESTRATOR_TOKEN and GREYLINE_BASE_URL must be set');
    process.exit(1);
  }

  const interactive = process.stdin.isTTY === true;
  const client = new GreylineClient();
  const rl = interactive ? readline.createInterface({ input, output }) : null;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const failures: Array<{ step: SmokeStep; err: string }> = [];

  try {
    for (const step of STEPS) {
      const appArg = typeof step.args.app === 'string' ? ` ${step.args.app}` : '';
      const tag = `[${step.action}${appArg}]`;
      console.log(`\n${tag} ${step.description}`);
      if (step.destructive) {
        if (!rl) {
          console.log(`${tag} skipped (non-interactive run — re-run from a terminal to enable)`);
          skipped += 1;
          continue;
        }
        const answer = (await rl.question(`${tag} DESTRUCTIVE — type 'yes' to proceed, anything else to skip: `)).trim();
        if (answer !== 'yes') {
          console.log(`${tag} skipped`);
          skipped += 1;
          continue;
        }
      }
      try {
        const r = await client.execute({ clientId, action: step.action, args: step.args });
        if (r.status === 'success') {
          console.log(`${tag} OK — exitCode=${r.exitCode}`);
          console.log(`   stdout (first 200 chars): ${(r.stdout ?? '').slice(0, 200)}`);
          passed += 1;
        } else {
          console.log(`${tag} FAIL — status=${r.status}, stderr=${(r.stderr ?? '').slice(0, 200)}`);
          failed += 1;
          failures.push({ step, err: r.stderr ?? `status=${r.status}` });
        }
      } catch (e) {
        console.log(`${tag} THROW — ${(e as Error).message}`);
        failed += 1;
        failures.push({ step, err: (e as Error).message });
      }
    }
  } finally {
    rl?.close();
  }

  console.log(`\n=== smoke-wave1 summary ===`);
  console.log(`passed: ${passed}, failed: ${failed}, skipped: ${skipped}`);
  if (failures.length) {
    for (const f of failures) console.log(`  ✗ ${f.step.action}: ${f.err}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
