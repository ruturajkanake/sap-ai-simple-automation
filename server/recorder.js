// Preloaded with `node --import` in front of src/index.js, so the CLI workflow
// stays untouched. Notes which element each agent action resolved to.
import { appendFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { locate } from './locators.js';

const record = (entry) => appendFileSync(process.env.RECORDER_FILE, `${JSON.stringify(entry)}\n`);

function watchFrame(frame) {
  if (frame.isRecorded) return frame;
  frame.isRecorded = true;
  const query = frame.$.bind(frame);
  frame.$ = async (selector) => {
    const id = /^\[data-sap-ai-id="(.+)"\]$/.exec(selector)?.[1];
    if (!id) return query(selector);
    // Exactly one entry per lookup, found or not: script.js pairs them with the
    // agent's history in order. Recording must never change a run's outcome.
    let entry = { id, candidate: null };
    try {
      const handle = await query(selector);
      if (handle) entry = { id, ...await locate(frame, handle).catch(() => ({ candidate: null })) };
      return handle;
    } finally {
      record(entry);
    }
  };
  return frame;
}

function watchPage(page) {
  const goto = page.goto.bind(page);
  const frames = page.frames.bind(page);
  page.goto = (url, options) => {
    record({ goto: url });
    return goto(url, options);
  };
  page.frames = () => frames().map(watchFrame);
  return page;
}

function watchContext(context) {
  const newPage = context.newPage.bind(context);
  context.newPage = async () => watchPage(await newPage());
  return context;
}

for (const method of ['launch', 'connectOverCDP']) {
  const open = chromium[method].bind(chromium);
  chromium[method] = async (...args) => {
    const browser = await open(...args);
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...contextArgs) => watchContext(await newContext(...contextArgs));
    return browser;
  };
}
const launchPersistentContext = chromium.launchPersistentContext.bind(chromium);
chromium.launchPersistentContext = async (...args) => watchContext(await launchPersistentContext(...args));
