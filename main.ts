// Sandbox entrypoint for predicted-crypto-week-02 (Node 22+, standard library only).
// Copies PREDICTED.json from MAKEFUN_BOT_DIR (default '/bot') to MAKEFUN_OUTPUT_DIR (default '/output').

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });

try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Failed to copy PREDICTED.json from ${botDir} to ${outputDir}: ${message}`);
  process.exit(1);
}
