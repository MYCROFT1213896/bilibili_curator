#!/usr/bin/env node
import {
  HOST_FROZEN_IMPORTS,
  assertHostImportBoundary
} from "../src/host/import-boundary.mjs";
import { toPublicHostError } from "../src/host/errors.mjs";

try {
  const result = await assertHostImportBoundary();
  const details = process.argv.slice(2).includes("--details");
  process.stdout.write(`${JSON.stringify({
    ok: true,
    entry_count: result.entries.length,
    module_count: result.files.length,
    violation_count: 0,
    ...(details ? {
      entries: result.entries,
      retained_imports: result.files,
      edges: result.edges,
      frozen_blocklist: HOST_FROZEN_IMPORTS,
      violations: result.violations
    } : {})
  }, null, details ? 2 : 0)}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: toPublicHostError(error) })}\n`);
  process.exitCode = 1;
}
