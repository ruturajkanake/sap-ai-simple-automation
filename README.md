# SAP AI Automation Testing Agent

A small Node.js browser agent for SAP UI5 testing. It uses Playwright for browser control, an in-page **browser-use-style `buildDomTree`** snapshot to identify interactive elements, and Azure OpenAI structured JSON output to choose each next action.

## Setup

Requires Node.js 22+ and an Azure OpenAI API key, endpoint, and vision-capable model deployment that supports Structured Outputs.

```bash
npm install
cp .env.example .env
# Set AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY, and AZURE_OPENAI_DEPLOYMENT in .env
```

By default, the agent launches the locally installed Google Chrome browser (`PLAYWRIGHT_BROWSER_CHANNEL=chrome`), so `npm run browser:install` is not required. Use that command only if you want Playwright's managed Chromium instead.

`AZURE_OPENAI_ENDPOINT` must be the Azure resource endpoint, for example `https://your-resource-name.openai.azure.com`, not an Azure Portal or Foundry browser URL. Use a key from that exact resource's **Keys and Endpoint** page. The agent appends `/openai/v1/` automatically.

For a corporate OpenAI-compatible gateway such as `https://orgname.com/openai-chat/`, set `AZURE_OPENAI_BASE_URL` instead. Its path is used exactly as provided; the agent does not append `/openai/v1/`.

Corporate Azure API Management gateways use `Ocp-Apim-Subscription-Key` by default. The agent automatically uses that header for `AZURE_OPENAI_BASE_URL`; set `AZURE_OPENAI_API_KEY_HEADER` only when your gateway documents another header.

## Run

Plain-text goal:

```bash
npm start -- "https://your-sap-host.example/app" "Log in and verify the Sales Orders list is visible"
```

Structured test steps can be supplied in execution order through `TEST_STEPS_JSON` or `TEST_STEPS_FILE`. Do not combine either with a plain-text goal argument.

```bash
TEST_STEPS_FILE=./test-steps.json npm start -- "https://your-sap-host.example/home"
```

`TEST_STEPS_JSON` accepts the same JSON array directly, but `TEST_STEPS_FILE` is easier for larger step definitions or JSON containing quotes. Structured runs default to at least four agent actions per step (minimum `25`); override with `MAX_STEPS`.

The run writes a screenshot for each decision and a `result.json` under `artifacts/`.

## SAP authentication

Set `SAP_AUTH_REQUIRED=true` to run an authentication phase before the test goal. The agent opens `SAP_LOGIN_URL` (or the positional URL), signs in with the configured credentials, then opens `SAP_HOME_PAGE_URL` (or the positional URL) before executing the goal.

```bash
SAP_AUTH_REQUIRED=true \
SAP_USERNAME=your-test-user-or-email \
SAP_PASSWORD=your-test-password \
npm start -- "https://your-sap-host.example/home"
```

`SAP_USERNAME` may contain either a username or an email address. `USERNAME`/`PASSWORD` are accepted as fallbacks for `SAP_USERNAME`/`SAP_PASSWORD`. Optional overrides are `SAP_LOGIN_URL`, `SAP_HOME_PAGE_URL`, and `LOGIN_MAX_STEPS` (default `15`).

Credentials are sent to the browser only as `$ENV_VAR` references; Azure OpenAI receives the reference names, never the resolved values.

## Local Chrome

The default setup launches a new local Chrome window with a temporary browser profile:

```dotenv
PLAYWRIGHT_BROWSER_CHANNEL=chrome
HEADLESS=false
```

To reuse your already-open Chrome profile and its signed-in session, enable remote debugging in Chrome, then set the CDP URL. On Windows, close Chrome first and start it from PowerShell:

```powershell
& "$env:ProgramFiles\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222
```

```dotenv
PLAYWRIGHT_CDP_URL=http://127.0.0.1:9222
```

The agent opens a new tab in that existing profile. It disconnects when the run ends and does not intentionally close the Chrome process. CDP control is Chromium-only and provides less complete browser control than a Playwright-launched browser.

## Agent loop

When `SAP_AUTH_REQUIRED=true`, the CLI runs this loop once for the authentication goal and then again for the test goal.

1. Navigates to the SAP URL and allows UI5 to render.
2. Executes `buildDomTree` in the page and every browser frame, assigning ephemeral `data-sap-ai-id` attributes to visible interactive nodes.
3. Takes a screenshot and sends it, the goal, and compact DOM data to Azure OpenAI.
4. Requires strict Azure OpenAI JSON conforming to `action`, `target_id`, `text_value`, `file_path`, and `reasoning`.
5. Clicks, types, or uploads a file to the selected target, and repeats until `done`, `fail`, or `MAX_STEPS`.

If a UI5 rerender removes the chosen element after Azure OpenAI has selected it, the agent records the stale target, refreshes the DOM and screenshot, and requests a new action instead of terminating the run.

Before each browser action, the target is scrolled into view. Nodes Playwright still reports as not clickable are treated as a recoverable UI state: the agent records the result, re-observes the page, and selects again.

`type` actions are allowed only on DOM nodes explicitly marked `editable: true` (a writable native input/textarea or contenteditable node). This prevents an AI-selected focusable link or UI5 wrapper from receiving a typing action.

If Azure OpenAI returns an ID not present in the current snapshot, it receives up to two corrective retries with the valid IDs before the agent discards that snapshot and observes the UI again.

Azure OpenAI `fail` decisions receive up to two UI5 rechecks: each waits two seconds, takes fresh DOM/frame and screenshot observations, and asks again. Only a third consecutive `fail` ends the run.

Azure OpenAI 429/rate-limit errors use exponential retries (2/4/8/16/32 seconds). Set `AZURE_OPENAI_DEPLOYMENT` to the Azure deployment name; `AZURE_OPENAI_MODEL` is accepted as an alias.

## Secret references in testing goals

Put credentials or other sensitive values in `.env`, then refer to them by their environment-variable name with a dollar sign. Azure OpenAI receives the reference, not its value.

```dotenv
USERNAME=my-test-user
PASSWORD=my-test-password
```

```bash
npm start -- "https://your-sap-host.example/app" 'Sign in with $USERNAME and $PASSWORD, then verify the home page loads'
```

`$NAME` references are recognized only when they are the complete `text_value` chosen by the model. The agent resolves them from `process.env` immediately before typing into the browser; resolved values are not added to the Azure OpenAI prompt, action history, console output, or artifacts. Quote the goal with single quotes in a shell so the shell does not expand `$USERNAME` before Node receives it.

Playwright execution logs identify the selected target and action. For typed values, they log only a literal-value length or an environment-variable name and length, never the value itself. A missing or empty referenced environment variable stops the action with a clear error instead of silently submitting an empty field.

## File uploads

File upload controls appear in the DOM as `uploadable: true`. Refer to a local file only through an environment variable; Azure OpenAI sees the reference token but never receives the path or file contents.

```dotenv
UPLOAD_FILE=/absolute/path/to/your-file.ext
```

```bash
npm start -- "https://your-sap-host.example/app" 'Upload $UPLOAD_FILE and verify the document is attached'
```

For an `upload` action, the agent accepts any complete uppercase `$NAME` reference in `file_path`, verifies that it resolves to a local file, and calls Playwright's `uploadFile()`. It logs only the environment-variable name, never the path or file contents.

The extractor includes iframe documents, so authentication and content modals rendered inside a frame appear in the action list and execute in the correct frame.

If navigation replaces a selected iframe after the snapshot, the agent treats the detached frame as a stale target and re-observes all frames instead of terminating.

## Safety notes

This is intentionally goal-driven and can act in a real SAP system. Point it at a non-production tenant and write testing goals that avoid irreversible actions. DOM IDs are only valid for the snapshot that generated them; the agent extracts the tree again after every UI change.
