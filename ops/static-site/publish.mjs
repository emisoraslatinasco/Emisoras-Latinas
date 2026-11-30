#!/usr/bin/env node
// Daily publisher entry point. Subcommands let the workflow stop before `npm ci` when nothing changed:
//   check    download the published manifest, fetch the slug feed, write <work>/plan.json and
//            `changed=true|false` to $GITHUB_OUTPUT        [--force-countries=gt,co]
//   run      download the build state, render the affected countries, guard, upload, delete and write
//            the state manifest last                       [--dry-run]
//   summary  print a counts-only Markdown summary (for $GITHUB_STEP_SUMMARY)
// Common: --work=<dir> (default dist/publish). Environment: see ops/static-site/README.md.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, runCheck, runPublish, summaryMarkdown, UsageError } from './lib/publish.mjs';

function scrub(text, cfg) {
  return [cfg?.secretAccessKey, cfg?.accessKeyId].filter(Boolean).reduce((t, s) => t.split(s).join('[redacted]'), String(text));
}

async function main() {
  let cfg;
  try {
    cfg = loadConfig({ argv: process.argv.slice(2) });
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${error.message}`);
      process.exit(2);
    }
    throw error;
  }

  try {
    if (cfg.command === 'check') await runCheck(cfg);
    else if (cfg.command === 'run') await runPublish(cfg);
    else {
      const read = (name) => {
        const file = path.join(cfg.workDir, name);
        return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
      };
      const plan = read('plan.json');
      process.stdout.write(summaryMarkdown({ plan: plan ?? { changed: false, countries: [], counts: { added: 0, changed: 0, removed: 0 } }, result: read('result.json') }));
    }
  } catch (error) {
    console.error(`error: ${scrub(error.message, cfg)}`);
    process.exit(error instanceof UsageError ? 2 : 1);
  }
}

main();
