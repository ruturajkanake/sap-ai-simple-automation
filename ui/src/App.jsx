import { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';

const EXAMPLES = [
  { title: 'Check a list', prompt: 'Open the Sales Orders app and verify the list is visible' },
  { title: 'Check a form', prompt: 'Open Create Sales Order and verify the Order Type field is shown. Do not save.' }
];

function greeting() {
  const hour = new Date().getHours();
  return hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
}

function groupByDay(tests) {
  const today = new Date().toDateString();
  const yesterday = new Date(Date.now() - 86_400_000).toDateString();
  const groups = { Today: [], Yesterday: [], Earlier: [] };
  for (const test of tests) {
    const day = new Date(test.createdAt).toDateString();
    groups[day === today ? 'Today' : day === yesterday ? 'Yesterday' : 'Earlier'].push(test);
  }
  return Object.entries(groups).filter(([, items]) => items.length);
}

/** Posts a request and calls onEvent for each JSON line the server streams. */
async function post(path, body, signal, onEvent) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'The request failed.');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    lines.forEach((line) => onEvent(JSON.parse(line)));
  }
}

export default function App() {
  const [tests, setTests] = useState([]);
  const [search, setSearch] = useState('');
  const [view, setView] = useState({ name: 'new' });
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [run, setRun] = useState(null);
  const controller = useRef(null);

  const loadTests = () => fetch('/api/tests').then((response) => response.json()).then(setTests).catch(() => {});
  useEffect(() => { loadTests(); }, []);

  const running = run?.status === 'running';
  const credentials = { username, setUsername, password, setPassword };
  const selected = view.name === 'saved' && tests.find((test) => test.id === view.id);

  async function start(title, path, body) {
    controller.current = new AbortController();
    setRun({ title, status: 'running', lines: [], replay: path === '/api/replay' });
    setView({ name: 'run' });
    let result;
    try {
      await post(path, { ...body, username, password }, controller.current.signal, (event) => {
        if (event.type === 'result') result = event;
        else setRun((current) => ({ ...current, lines: [...current.lines, event] }));
      });
      result ??= { ok: false, error: 'The connection to the server was lost.' };
    } catch (error) {
      result = { ok: false, error: error.name === 'AbortError' ? 'Stopped.' : error.message };
    }
    setRun((current) => ({ ...current, status: result.ok ? 'passed' : 'failed', result }));
    if (result.savedId) loadTests();
  }

  const visible = tests.filter((test) => test.name.toLowerCase().includes(search.trim().toLowerCase()));
  const title = view.name === 'new' ? 'New test' : view.name === 'run' ? run.title : selected?.name;

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="logo"><Icon name="flask" size={20} /></span>
          <div><strong>SAP Test Agent</strong><small>Test automation</small></div>
        </div>
        <button className="new-test" onClick={() => setView({ name: 'new' })}>
          <span><Icon name="plus" size={16} /></span>New test
        </button>
        <label className="search">
          <Icon name="search" size={16} />
          <input aria-label="Search saved tests" placeholder="Search saved tests" value={search} onChange={(event) => setSearch(event.target.value)} />
        </label>
        <nav aria-label="Saved tests">
          {groupByDay(visible).map(([day, items]) => (
            <section key={day}>
              <h2>{day}</h2>
              {items.map((test) => (
                <button key={test.id} title={test.name} className="saved" aria-current={selected?.id === test.id || undefined} onClick={() => setView({ name: 'saved', id: test.id })}>
                  <Icon name="script" size={15} /><span>{test.name}</span>
                </button>
              ))}
            </section>
          ))}
          {!visible.length && <p className="empty">{tests.length ? 'No saved tests match.' : 'Tests that pass are saved here to run again.'}</p>}
        </nav>
        {run && view.name !== 'run' && (
          <button className="latest" onClick={() => setView({ name: 'run' })}>{running ? 'Test running' : 'Latest run'}</button>
        )}
        <footer><Icon name="lock" size={13} />Confidential – Internal Use Only</footer>
      </aside>

      <main>
        <header>
          <h1 title={title}>{title}</h1>
          <span className="pill"><Icon name="lock" size={13} />Confidential</span>
        </header>
        <div className="content">
          {view.name === 'new' && <NewTest {...{ url, setUrl, credentials, running }} onRun={(name, body) => start(name, '/api/run', body)} />}
          {view.name === 'run' && <Run run={run} onStop={() => controller.current.abort()} onOpen={(id) => setView({ name: 'saved', id })} />}
          {selected && <SavedTest key={selected.id} {...{ test: selected, credentials, running }} onRun={() => start(selected.name, '/api/replay', { id: selected.id })} />}
        </div>
      </main>
    </div>
  );
}

function Credentials({ username, setUsername, password, setPassword }) {
  return (
    <>
      <label>Username<input value={username} autoComplete="off" placeholder="Username or email" onChange={(event) => setUsername(event.target.value)} /></label>
      <label>Password<input type="password" value={password} autoComplete="new-password" placeholder="Password" onChange={(event) => setPassword(event.target.value)} /></label>
    </>
  );
}

function NewTest({ url, setUrl, credentials, running, onRun }) {
  const [prompt, setPrompt] = useState('');
  const [file, setFile] = useState(null);
  const [error, setError] = useState('');
  const picker = useRef(null);
  const urlInput = useRef(null);
  const ready = Boolean(file || prompt.trim()) && !running;

  async function attach(event) {
    const chosen = event.target.files[0];
    event.target.value = '';
    if (!chosen) return;
    const steps = await chosen.text();
    try {
      JSON.parse(steps.replace(/^\uFEFF/, ''));
    } catch {
      setError(`${chosen.name} is not valid JSON.`);
      return;
    }
    setError('');
    setFile({ name: chosen.name, steps });
  }

  function submit(event) {
    event?.preventDefault();
    if (!ready) return;
    if (!/^https?:\/\/\S+$/i.test(url.trim())) {
      setError('Enter the full application URL, starting with https://.');
      urlInput.current.focus();
      return;
    }
    if (Boolean(credentials.username.trim()) !== Boolean(credentials.password)) {
      setError('Enter both a username and a password, or leave both empty.');
      return;
    }
    onRun(file ? file.name : prompt.trim(), file ? { url, steps: file.steps } : { url, prompt });
  }

  return (
    <form className="home" onSubmit={submit}>
      <span className="logo large"><Icon name="flask" size={28} /></span>
      <h2>{greeting()}</h2>
      <p className="lead">Describe what to test in your SAP application, or attach a JSON file with the test steps.</p>

      <div className="composer">
        {file ? (
          <div className="file">
            <Icon name="script" size={16} /><span>{file.name}</span>
            <button type="button" aria-label="Remove file" onClick={() => setFile(null)}><Icon name="close" size={14} /></button>
          </div>
        ) : (
          <textarea
            aria-label="Test prompt" rows={2} placeholder="Describe the test" value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) submit(event);
            }}
          />
        )}
        <div className="toolbar">
          <button type="button" className="pill-button" onClick={() => picker.current.click()}><Icon name="attach" size={15} />Attach JSON</button>
          <input ref={picker} type="file" accept=".json,application/json" hidden onChange={attach} />
          <span className="hint"><kbd>Enter</kbd> to run, <kbd>Shift</kbd> + <kbd>Enter</kbd> for a new line</span>
          <button className="send" aria-label="Run test" disabled={!ready}><Icon name="send" size={17} /></button>
        </div>
      </div>

      <div className="card fields">
        <label className="wide">Application URL<input ref={urlInput} type="text" inputMode="url" value={url} placeholder="https://your-sap-host.example/home" onChange={(event) => setUrl(event.target.value)} /></label>
        <Credentials {...credentials} />
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {running && <p className="note">A test is running. Wait for it to finish before starting another.</p>}

      <div className="examples">
        {EXAMPLES.map((example) => (
          <button type="button" className="card" key={example.title} onClick={() => { setFile(null); setPrompt(example.prompt); }}>
            <strong>{example.title}</strong><span>{example.prompt}</span>
          </button>
        ))}
      </div>
      <p className="note">The agent acts in a real system, so use a non-production tenant. Keep passwords out of the prompt.</p>
    </form>
  );
}

/** Groups raw process output into numbered steps with their details. */
function toSteps(lines) {
  const items = [];
  for (const { text, stream } of lines) {
    const step = /^Step \d+: (.*)$/.exec(text);
    if (/^Phase \d/.test(text)) items.push({ phase: text.replace(/^Phase \d+: (.)/, (_, first) => first.toUpperCase()) });
    else if (step && stream === 'out') {
      const [action, reasoning] = step[1].split(/ — (.*)/s);
      items.push(reasoning ? { text: reasoning, action: action.split(' ')[0], details: [] } : { text: step[1], details: [] });
    } else if (text.startsWith('[Playwright]') && items.at(-1)?.details) {
      items.at(-1).details.push(text.replace('[Playwright] ', '').replace(/ #\S+/, ''));
    }
  }
  return items;
}

function Run({ run, onStop, onOpen }) {
  const { status, result, lines } = run;
  const end = useRef(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }); }, [lines.length, status]);
  const steps = toSteps(lines);
  let number = 0;

  return (
    <div className="run">
      <p className="bubble">{run.title}</p>
      <ol className="steps">
        {steps.map((step, index) => step.phase ? <li className="phase" key={index}>{step.phase}</li> : (
          <li key={index}>
            <span className="number">{(number += 1)}</span>
            <div>
              {step.action && <b>{step.action}</b>}{step.text}
              {step.details.map((detail, position) => <small key={position}>{detail}</small>)}
            </div>
          </li>
        ))}
      </ol>
      {status === 'running' && (
        <div className="status" role="status">
          <span className="spinner" />{steps.length ? 'Running' : 'Starting the browser'}
          <button className="pill-button" onClick={onStop}><Icon name="stop" size={13} />Stop</button>
        </div>
      )}
      {status === 'passed' && (
        <div className="card outcome" role="status">
          <span className="badge"><Icon name="check" size={16} /></span>
          <div>
            <strong>{run.replay ? 'Replay completed' : 'Test passed'}</strong>
            <p>{run.replay ? 'Every recorded action ran. Expected results were not re-checked.' : 'The agent reported that the goal was verified.'}</p>
            {result.saveError && <p>The script could not be saved: {result.saveError}.</p>}
            {result.artifactDir && <p className="path">Screenshots: {result.artifactDir}</p>}
            {result.savedId && <button className="pill-button" onClick={() => onOpen(result.savedId)}><Icon name="script" size={14} />Open saved script</button>}
          </div>
        </div>
      )}
      {status === 'failed' && (
        <div className="card outcome failed" role="alert">
          <span className="badge"><Icon name="close" size={16} /></span>
          <div>
            <strong>{result.error === 'Stopped.' ? 'Test stopped' : 'Test failed'}</strong>
            <p>{result.error && result.error !== 'Stopped.' ? result.error : 'No script was saved.'}</p>
            {result.artifactDir && <p className="path">Screenshots: {result.artifactDir}</p>}
          </div>
        </div>
      )}
      {lines.length > 0 && (
        <details open={status === 'failed' || undefined}>
          <summary>Full log</summary>
          <pre>{lines.map((line) => line.text).join('\n')}</pre>
        </details>
      )}
      <div ref={end} />
    </div>
  );
}

function SavedTest({ test, credentials, running, onRun }) {
  return (
    <form className="run" onSubmit={(event) => { event.preventDefault(); onRun(); }}>
      <p className="meta">{test.url}<br />Saved {new Date(test.createdAt).toLocaleString()}</p>
      {test.needsCredentials && (
        <>
          <div className="card fields"><Credentials {...credentials} /></div>
          <p className="note left">Passwords are never saved. Leave both fields empty to use the values in .env.</p>
        </>
      )}
      <button className="primary" disabled={running}><Icon name="play" size={14} />{running ? 'A test is running' : 'Run script'}</button>
      <ol className="steps">
        {test.steps.map((step, index) => <li key={index}><span className="number">{index + 1}</span><div>{step}</div></li>)}
      </ol>
      <details><summary>Playwright script</summary><pre>{test.source}</pre></details>
      <p className="path">saved-tests/{test.id}.mjs</p>
    </form>
  );
}
