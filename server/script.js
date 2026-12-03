import { replaceSavePickerWithDownload } from '../src/agent.js';
import { literal, toCode } from './locators.js';

const SECRET = /^\$([A-Z_][A-Z0-9_]*)$/;

/**
 * Builds a standalone Playwright script. The recording says which element each
 * action hit; the agent's history says which actions executed, and keeps
 * secrets as $NAME references.
 */
export function buildScript({ meta, recording, histories }) {
  const phases = [];
  for (const entry of recording) {
    if (entry.goto) phases.push({ url: entry.goto, elements: [] });
    else phases.at(-1).elements.push(entry);
  }
  if (phases.length !== histories.length) throw new Error('the recording is incomplete');

  const steps = [];
  phases.forEach(({ url, elements }, index) => {
    steps.push({
      title: `Open ${new URL(url).host}`,
      code: [`await page.goto(${literal(url)}, { waitUntil: 'domcontentloaded', timeout: 60_000 });`]
    });
    const lookups = histories[index].filter(({ action, result }) =>
      ['click', 'type', 'upload'].includes(action.action) && result !== 'target_frame_unavailable');
    if (lookups.length !== elements.length) throw new Error('the recording does not match the executed steps');
    lookups.forEach(({ action, result }, position) => {
      if (result !== 'executed') return;
      const element = elements[position];
      if (element.id !== action.target_id) throw new Error('the recording does not match the executed steps');
      if (!element.candidate) throw new Error(`no reliable locator was found for step "${action.reasoning}"`);
      steps.push(toStep(action, element));
    });
  });
  return render({ ...meta, steps: steps.map((step) => step.title) }, steps);
}

function toStep(action, element) {
  const target = toCode(element);
  if (action.action === 'click') {
    return { title: `Click ${element.label}`, code: [`await ${target}.click();`] };
  }
  if (action.action === 'upload') {
    return { title: `Upload a file to ${element.label}`, code: [`await ${target}.setInputFiles(env(${literal(SECRET.exec(action.file_path)[1])}));`] };
  }
  const reference = SECRET.exec(action.text_value)?.[1];
  // A password written literally in the prompt must not end up in a saved file.
  const value = reference || element.isPassword ? `env(${literal(reference ?? 'SAP_PASSWORD')})` : literal(action.text_value);
  return { title: `Type into ${element.label}`, code: [`await enter(${target}, ${value});`] };
}

function render(meta, steps) {
  return `// @meta ${literal(meta)}
// Replays the recorded actions without AI. It fails when an action cannot be
// performed; it does not re-check expected results. Add assertions where needed.
import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

function env(name) {
  const value = process.env[name];
  if (!value) throw new Error(\`Missing environment variable: \${name}\`);
  return value;
}

const { PLAYWRIGHT_CDP_URL, PLAYWRIGHT_EXECUTABLE_PATH, PLAYWRIGHT_BROWSER_CHANNEL, HEADLESS } = process.env;
const contextOptions = { viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 };
// Temporary profile that downloads PDFs instead of opening Chrome's viewer.
const profileDir = PLAYWRIGHT_CDP_URL ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'sap-agent-profile-'));
if (profileDir) {
  fs.mkdirSync(path.join(profileDir, 'Default'));
  fs.writeFileSync(path.join(profileDir, 'Default', 'Preferences'), JSON.stringify({
    plugins: { always_open_pdf_externally: true },
    download: { prompt_for_download: false }
  }));
}
const browser = PLAYWRIGHT_CDP_URL ? await chromium.connectOverCDP(PLAYWRIGHT_CDP_URL) : undefined;
const context = browser
  ? await browser.newContext(contextOptions)
  : await chromium.launchPersistentContext(profileDir, {
      ...contextOptions,
      headless: HEADLESS !== 'false',
      ...(PLAYWRIGHT_EXECUTABLE_PATH
        ? { executablePath: PLAYWRIGHT_EXECUTABLE_PATH }
        : { channel: PLAYWRIGHT_BROWSER_CHANNEL || 'chrome' })
    });
// Turns Chrome's file-system Save As picker into a normal download.
await context.addInitScript(${replaceSavePickerWithDownload.toString().replace(/^export /, '')});
// Keep downloads: Playwright deletes them when the browser closes.
const saves = [];
context.on('page', (opened) => opened.on('download', (download) => {
  const file = \`artifacts/replay-downloads/\${Date.now()}-\${download.suggestedFilename()}\`;
  saves.push(download.saveAs(file).then(() => console.log(\`Downloaded \${file}\`)));
}));
const initialPages = context.pages();
const page = await context.newPage();
await Promise.all(initialPages.map((initialPage) => initialPage.close()));

async function enter(target, value) {
  await target.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type(value);
  await page.keyboard.press('Tab');
}

let count = 0;
async function step(title, run) {
  count += 1;
  console.log(\`Step \${count}: \${title}\`);
  await run();
  await page.waitForTimeout(2_000); // SAP UI5 async loading interval
}

try {
${steps.map(({ title, code }) => `  await step(${literal(title)}, async () => {\n${code.map((line) => `    ${line}`).join('\n')}\n  });`).join('\n')}
  console.log('Replay finished.');
} finally {
  await Promise.allSettled(saves);
  await context.close().catch(() => {});
  if (browser) await browser.close();
  if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
`;
}
