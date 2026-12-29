import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function compareBeacon(pin, report) {
  for (const field of ['fixture', 'steps', 'effects', 'variants']) {
    assert.deepEqual(report[field], pin[field], `Beacon ${field} differs from the pinned contract`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , fixture, ...results] = process.argv;
  if (!fixture || !results.length) throw new Error('Usage: node compare.mjs path/to/docs/beacon-v2.json result.json [result.json ...]');
  const json = async path => JSON.parse(await readFile(path, 'utf8'));
  const pin = await json(fixture);
  for (const path of results) {
    const report = await json(path);
    compareBeacon(pin, report);
    console.log(`${path}: ${report.steps.length} steps, ${report.effects.length} applied effects, ${report.variants.length} variants match`);
  }
}
