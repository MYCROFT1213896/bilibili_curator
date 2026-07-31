#!/usr/bin/env node
import { assertHostImportBoundary } from "../src/host/import-boundary.mjs";
import { toPublicHostError } from "../src/host/errors.mjs";

try {
  const result = await assertHostImportBoundary();
  process.stdout.write(`${JSON.stringify({
    ok: true,
    entry_count: result.entries.length,
    module_count: result.files.length,
    violation_count: 0
  })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: toPublicHostError(error) })}\n`);
  process.exitCode = 1;
}
