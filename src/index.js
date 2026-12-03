import 'dotenv/config';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { runSapTestAgent } from './agent.js';
import { formatTestStepsGoal, parseTestStepsJson } from './test-steps.js';

const USERNAME_ENV_VARS = ['SAP_USERNAME', 'USERNAME'];
const PASSWORD_ENV_VARS = ['SAP_PASSWORD', 'PASSWORD'];

const [url, ...goalParts] = process.argv.slice(2);
const goalArgument = goalParts.join(' ').trim();
const testStepsJson = process.env.TEST_STEPS_JSON?.trim();
const testStepsFile = process.env.TEST_STEPS_FILE?.trim();

if (testStepsJson && testStepsFile) {
  console.error('TEST_STEPS_JSON and TEST_STEPS_FILE cannot be used together.');
  process.exit(2);
}

let goal = goalArgument;
let structuredStepCount = 0;
if (testStepsJson || testStepsFile) {
  if (goalArgument) {
    console.error('A plain-text goal cannot be combined with TEST_STEPS_JSON or TEST_STEPS_FILE.');
    process.exit(2);
  }

  let source = testStepsJson;
  let sourceName = 'TEST_STEPS_JSON';
  if (testStepsFile) {
    sourceName = `TEST_STEPS_FILE (${testStepsFile})`;
    try {
      source = await fs.readFile(path.resolve(testStepsFile), 'utf8');
    } catch (error) {
      console.error(`Could not read TEST_STEPS_FILE: ${error.message}`);
      process.exit(2);
    }
  }

  try {
    const steps = parseTestStepsJson(source, sourceName);
    structuredStepCount = steps.length;
    goal = formatTestStepsGoal(steps);
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
}

if (!url || !goal) {
  console.error('Usage: npm start -- <sap-url> "<plain-text testing goal>"');
  console.error('   or: TEST_STEPS_JSON=\'[...]\' npm start -- <sap-url>');
  console.error('   or: TEST_STEPS_FILE=./steps.json npm start -- <sap-url>');
  process.exit(2);
}

function isEnabled(value) {
  return ['true', '1', 'yes'].includes((value ?? '').toLowerCase());
}

function firstConfiguredEnv(names) {
  return names.find((name) => typeof process.env[name] === 'string' && process.env[name].trim().length > 0);
}

function positiveIntegerEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

const authRequired = isEnabled(process.env.SAP_AUTH_REQUIRED);
let authentication;
if (authRequired) {
  const usernameEnv = firstConfiguredEnv(USERNAME_ENV_VARS);
  const passwordEnv = firstConfiguredEnv(PASSWORD_ENV_VARS);
  if (!usernameEnv || !passwordEnv) {
    console.error('SAP_AUTH_REQUIRED=true requires a username/email env var (SAP_USERNAME or USERNAME) and a password env var (SAP_PASSWORD or PASSWORD).');
    process.exit(2);
  }
  authentication = {
    usernameReference: `$${usernameEnv}`,
    passwordReference: `$${passwordEnv}`
  };
}

const loginUrl = process.env.SAP_LOGIN_URL || process.env.LOGIN_URL || url;
const homePageUrl = process.env.SAP_HOME_PAGE_URL || process.env.HOME_PAGE_URL || url;
const loginMaxSteps = positiveIntegerEnv('LOGIN_MAX_STEPS', 15);
const model = process.env.AZURE_OPENAI_DEPLOYMENT || process.env.AZURE_OPENAI_MODEL;
const defaultMaxSteps = structuredStepCount > 0 ? Math.max(25, structuredStepCount * 4) : 25;
const maxSteps = positiveIntegerEnv('MAX_STEPS', defaultMaxSteps);

const artifactDir = path.resolve('artifacts', new Date().toISOString().replaceAll(':', '-'));
await fs.mkdir(artifactDir, { recursive: true });
const cdpUrl = process.env.PLAYWRIGHT_CDP_URL;
const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
const browserChannel = executablePath ? undefined : (process.env.PLAYWRIGHT_BROWSER_CHANNEL || 'chrome');
const isConnectedBrowser = Boolean(cdpUrl);
const contextOptions = { viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 };
// A launched Chrome gets a new temporary profile, deleted after the run, so
// nothing is reused between runs. The profile makes Chrome download PDFs
// instead of opening its PDF viewer, whose download button always shows a
// Save As window that Playwright cannot answer.
const profileDir = isConnectedBrowser ? undefined : await fs.mkdtemp(path.join(os.tmpdir(), 'sap-agent-profile-'));
if (profileDir) {
  await fs.mkdir(path.join(profileDir, 'Default'));
  await fs.writeFile(path.join(profileDir, 'Default', 'Preferences'), JSON.stringify({
    plugins: { always_open_pdf_externally: true },
    download: { prompt_for_download: false }
  }));
}
const browser = isConnectedBrowser ? await chromium.connectOverCDP(cdpUrl) : undefined;
let context;
try {
  // CDP mode creates a new isolated context in the existing Chrome; it does
  // not reuse that profile's cookies or storage.
  context = isConnectedBrowser
    ? await browser.newContext(contextOptions)
    : await chromium.launchPersistentContext(profileDir, {
        ...contextOptions,
        headless: process.env.HEADLESS !== 'false',
        ...(browserChannel ? { channel: browserChannel } : {}),
        ...(executablePath ? { executablePath } : {})
      });
  const initialPages = context.pages();
  const page = await context.newPage();
  // A launched persistent context opens with a blank tab; close it once the
  // test page exists so the browser window stays open.
  await Promise.all(initialPages.map((initialPage) => initialPage.close()));
  let result;

  if (authentication) {
    const loginArtifactDir = path.join(artifactDir, 'login');
    await fs.mkdir(loginArtifactDir, { recursive: true });
    const loginGoal = 'Authenticate to the SAP application before executing the test steps. ' +
      'If a sign-in page is shown, enter the username or email using the complete secret reference ' +
      `${authentication.usernameReference} and the password using ${authentication.passwordReference}. ` +
      'Submit the form and return done only after the authenticated SAP home page or launchpad is visible. ' +
      'Use fail if authentication is rejected or cannot be completed.';

    console.log('Phase 1: SAP authentication');
    const loginResult = await runSapTestAgent({
      page,
      url: loginUrl,
      goal: loginGoal,
      artifactDir: loginArtifactDir,
      model,
      maxSteps: loginMaxSteps
    });
    await fs.writeFile(path.join(loginArtifactDir, 'result.json'), JSON.stringify(loginResult, null, 2));

    if (loginResult.status !== 'done') {
      result = {
        status: 'fail',
        phase: 'authentication',
        reason: 'SAP authentication did not complete successfully.',
        authentication: {
          status: loginResult.status,
          artifactDir: loginArtifactDir
        }
      };
    } else {
      console.log('Phase 2: structured test steps');
      const postAuthGoal = 'SAP authentication has already completed successfully. ' +
        `If a sign-in page is unexpectedly visible, complete it using ${authentication.usernameReference} ` +
        `and ${authentication.passwordReference}; otherwise continue directly.\n\n${goal}`;
      result = await runSapTestAgent({ page, url: homePageUrl, goal: postAuthGoal, artifactDir, model, maxSteps });
      result.authentication = {
        status: 'done',
        artifactDir: loginArtifactDir
      };
    }
  } else {
    result = await runSapTestAgent({ page, url, goal, artifactDir, model, maxSteps });
  }

  await fs.writeFile(path.join(artifactDir, 'result.json'), JSON.stringify(result, null, 2));
  console.log(`Test ${result.status}. Artifacts: ${artifactDir}`);
  process.exitCode = result.status === 'done' ? 0 : 1;
} finally {
  if (context) await context.close().catch(() => {});
  // With connectOverCDP, close() disconnects this client from Chrome; it does
  // not intentionally shut down the user-launched browser instance.
  if (browser) await browser.close();
  // Windows can keep profile files locked briefly after Chrome exits.
  if (profileDir) await fs.rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
}
