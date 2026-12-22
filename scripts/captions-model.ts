#!/usr/bin/env tsx
/**
 * Install a whisper.cpp model.
 *
 *   npm run captions:model                      # the recommended one
 *   npm run captions:model -- small             # a smaller one
 *   npm run captions:model -- --list
 *
 * A separate command rather than something the render does on its own,
 * because half a gigabyte arriving unannounced during a render is not a
 * surprise anybody wants, and the choice between them is a real one: it is
 * the difference between captions that spell your guests' names right and
 * captions you have to go and fix.
 */
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import {
  DEFAULT_WHISPER_MODEL,
  downloadModel,
  findModel,
  modelDirectory,
  modelInstalled,
  modelPath,
  whisperBinary,
  whisperVersion,
  WHISPER_MODELS,
} from './lib/whisper';

const GREEN = '\u001b[32m';
const RED = '\u001b[31m';
const YELLOW = '\u001b[33m';
const DIM = '\u001b[2m';
const BOLD = '\u001b[1m';
const RESET = '\u001b[0m';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const wanted = argv.find((arg) => !arg.startsWith('-')) ?? DEFAULT_WHISPER_MODEL;
  const assumeYes = argv.includes('--yes') || argv.includes('-y');

  if (argv.includes('--list')) {
    console.log(`\n${BOLD}Models${RESET} ${DIM}(installed into ${modelDirectory()})${RESET}`);
    for (const entry of WHISPER_MODELS) {
      const installed = await modelInstalled(entry);
      console.log(
        `  ${installed ? GREEN + '✓' + RESET : ' '} ${entry.id.padEnd(22)} ` +
          `${formatBytes(entry.approxBytes).padStart(8)}  ${DIM}${entry.note}${RESET}`,
      );
    }
    console.log(`\n${DIM}Default: ${DEFAULT_WHISPER_MODEL}${RESET}`);
    return;
  }

  const binary = whisperBinary();
  const version = await whisperVersion(binary);
  if (version === 'unknown') {
    console.log(
      `${YELLOW}Could not run "${binary}".${RESET} ` +
        `${DIM}Install it with \`brew install whisper-cpp\`. ` +
        `The model will still download; it just will not be usable yet.${RESET}`,
    );
  } else {
    console.log(`${DIM}whisper: ${binary} (${version})${RESET}`);
  }

  const entry = findModel(wanted);
  if (await modelInstalled(entry)) {
    const info = await stat(modelPath(entry));
    console.log(
      `${GREEN}${entry.id} is already installed${RESET} ` +
        `${DIM}${modelPath(entry)} · ${formatBytes(info.size)}${RESET}`,
    );
    return;
  }

  console.log(
    `\n${BOLD}${entry.id}${RESET} ${DIM}${entry.note}${RESET}\n` +
      `  about ${formatBytes(entry.approxBytes)}, from huggingface.co\n` +
      `  into ${modelPath(entry)}`,
  );

  if (!assumeYes) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question('Download it? [y/N] ');
    rl.close();
    if (!['y', 'yes'].includes(answer.trim().toLowerCase())) {
      console.log(`${DIM}Nothing downloaded.${RESET}`);
      return;
    }
  }

  let lastShown = 0;
  await downloadModel(entry, (received, total) => {
    const now = Date.now();
    if (now - lastShown < 250 && received !== total) return;
    lastShown = now;
    const share = total ? `${Math.round((received / total) * 100)}%` : '';
    process.stdout.write(`\r${DIM}  ${formatBytes(received)} ${share}${RESET}   `);
  });
  process.stdout.write('\n');

  console.log(`${GREEN}Installed ${entry.id}.${RESET}`);
  console.log(
    `${DIM}Render with captions:  npm run render -- <sessionId> --hw --captions${RESET}`,
  );
}

main().catch((error: unknown) => {
  console.error(`\n${RED}${error instanceof Error ? error.message : String(error)}${RESET}`);
  process.exit(1);
});
