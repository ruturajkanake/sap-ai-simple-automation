// Turns the element the agent acted on into a locator that still works in a
// later run. The agent's own data-sap-ai-id values exist for one snapshot only.

const GENERATED_ID = /__|:|\d{4,}/;

/** Runs in the page. Returns locator candidates, best first. */
function describeElement(element) {
  const clean = (value) => (value || '').replace(/\s+/g, ' ').trim();
  const tag = element.tagName.toLowerCase();
  const type = (element.getAttribute('type') || 'text').toLowerCase();
  const isField = ['input', 'textarea', 'select'].includes(tag) || element.isContentEditable;
  const inputRoles = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', search: 'searchbox', number: 'spinbutton' };
  const role = element.getAttribute('role') ||
    (tag === 'button' ? 'button' : tag === 'a' ? 'link' : tag === 'textarea' ? 'textbox' : tag === 'select' ? 'combobox' : '') ||
    (tag === 'input' && !['password', 'file'].includes(type) ? inputRoles[type] || 'textbox' : '');
  const labelledBy = (element.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)
    .map((id) => element.getRootNode().getElementById?.(id)?.textContent || '').join(' ');
  const label = clean(labelledBy) || clean(element.getAttribute('aria-label')) || clean(element.labels?.[0]?.textContent);
  // Never use a field's content as its name: it can hold typed data.
  const name = label || (isField ? '' : clean(element.innerText)) || clean(element.getAttribute('title'));

  const path = [];
  for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
    if (node !== element && node.id && !/__|:|\d{4,}/.test(node.id)) {
      path.unshift(`[id=${JSON.stringify(node.id)}]`);
      break;
    }
    const siblings = node.parentElement ? [...node.parentElement.children].filter((child) => child.tagName === node.tagName) : [node];
    path.unshift(node.tagName.toLowerCase() + (siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(node) + 1})` : ''));
  }

  return {
    id: element.id,
    role,
    name: name.length <= 120 ? name : '',
    label,
    isField,
    placeholder: clean(element.getAttribute('placeholder')),
    nameAttribute: element.getAttribute('name') || '',
    tag,
    path: path.join(' > '),
    isPassword: tag === 'input' && type === 'password'
  };
}

function candidatesFor(info) {
  const byId = info.id && { css: `[id=${JSON.stringify(info.id)}]` };
  return [
    byId && !GENERATED_ID.test(info.id) && byId,
    info.role && info.name && { role: info.role, name: info.name },
    info.isField && info.label && { label: info.label },
    info.placeholder && { placeholder: info.placeholder },
    info.nameAttribute && { css: `${info.tag}[name=${JSON.stringify(info.nameAttribute)}]` },
    byId,
    { css: info.path }
  ].filter(Boolean);
}

function toLocator(root, candidate) {
  if (candidate.role) return root.getByRole(candidate.role, { name: candidate.name, exact: true });
  if (candidate.label) return root.getByLabel(candidate.label, { exact: true });
  if (candidate.placeholder) return root.getByPlaceholder(candidate.placeholder, { exact: true });
  return root.locator(candidate.css);
}

/** Source-code literal that is also safe inside a line comment. */
export function literal(value) {
  return JSON.stringify(value).replace(/[\u2028\u2029]/g, (character) => `\\u${character.charCodeAt(0).toString(16)}`);
}

export function toCode({ frames, candidate }) {
  const root = ['page', ...frames.map((frame) => `.frameLocator(${literal(frame)})`)].join('');
  if (candidate.role) return `${root}.getByRole(${literal(candidate.role)}, { name: ${literal(candidate.name)}, exact: true })`;
  if (candidate.label) return `${root}.getByLabel(${literal(candidate.label)}, { exact: true })`;
  if (candidate.placeholder) return `${root}.getByPlaceholder(${literal(candidate.placeholder)}, { exact: true })`;
  return `${root}.locator(${literal(candidate.css)})`;
}

/** Picks the first candidate that resolves to exactly this element right now. */
async function pick(frame, handle, info, cssOnly = false) {
  for (const candidate of candidatesFor(info)) {
    if (cssOnly && !candidate.css) continue;
    try {
      const locator = toLocator(frame, candidate);
      if (await locator.count() !== 1) continue;
      if (await locator.evaluate((found, wanted) => found === wanted, handle, { timeout: 1_000 })) return candidate;
    } catch {
      // An unknown ARIA role or a rerender: try the next candidate.
    }
  }
  return null;
}

export async function locate(frame, handle) {
  const info = await handle.evaluate(describeElement);
  const candidate = await pick(frame, handle, info);
  const frames = [];
  for (let current = frame; current.parentFrame(); current = current.parentFrame()) {
    const owner = await current.frameElement();
    const found = await pick(current.parentFrame(), owner, await owner.evaluate(describeElement), true);
    if (!found) return { candidate: null };
    frames.unshift(found.css);
  }
  return { candidate, frames, isPassword: info.isPassword, label: info.name || info.placeholder || info.nameAttribute || info.tag };
}
