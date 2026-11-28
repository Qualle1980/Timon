// @ts-check
/**
 * Host tools in the Responses dialect of the ChatGPT plan route (P12 S7).
 *
 * The host's tools are offered as ONE top-level `namespace` tool. The model
 * answers with `function_call` items that carry `namespace` and `name` as
 * separate fields. The other documented form, an `additional_tools` input item,
 * is not used: it must keep its position in the resent history, and the
 * top-level form needs no such bookkeeping.
 *
 * Input is checked here before the host is asked: unreadable JSON or a schema
 * violation goes back to the model as an error output and the host is never
 * called. The host validates again; this check is a subset, never a superset.
 */

/** Namespace the host tools are offered under. */
export const TOOL_NAMESPACE = 'timon_host';

/** Function and namespace names the route accepts. */
const NAME_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * True when the schema fits the route's strict mode: every object closes its
 * properties and requires all of them. Otherwise the tool is sent non-strict
 * (strict on a schema that does not fit is refused by the API).
 *
 * @param {unknown} schema
 * @returns {boolean}
 */
export function fitsStrictMode(schema) {
  if (!isObject(schema)) return true;
  const props = isObject(schema.properties) ? schema.properties : null;
  if (schema.type === 'object' || props) {
    if (schema.additionalProperties !== false) return false;
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of Object.keys(props ?? {})) if (!required.includes(key)) return false;
    for (const sub of Object.values(props ?? {})) if (!fitsStrictMode(sub)) return false;
  }
  if (schema.items !== undefined && !fitsStrictMode(schema.items)) return false;
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const list = schema[key];
    if (Array.isArray(list) && !list.every(fitsStrictMode)) return false;
  }
  return true;
}

/** The host tools that change something in the mission's folder (P11). */
const CHANGING_TOOLS = new Set(['file_write', 'file_delete', 'git_add', 'git_commit']);

/**
 * What the namespace says, from what it holds: a General mission's tools research and submit a plan
 * and ask the person; files and git are named only when lent, and "change" only when a tool does.
 *
 * @param {readonly string[]} names
 * @returns {string}
 */
export function namespaceDescription(names) {
  const files = names.some((n) => n.startsWith('file_') || n.startsWith('git_'));
  const changes = names.some((n) => CHANGING_TOOLS.has(n));
  const folder = files ? `${changes ? 'read and change' : 'read'} files and git in this mission's folder` : '';
  if (names.some((n) => n.startsWith('general_'))) {
    const ask = names.includes('question') ? ', ask the person with `question`' : '';
    return 'Tools of the Timon host for the General: research evidence for a plan and submit it to the plan gate '
      + `(general_*)${ask}${folder ? `, ${folder}` : ''}. The General starts no work itself: the person approves a researched plan in the app.`;
  }
  return `Tools of the Timon host: ${folder || 'this mission\'s host tools'}.`;
}

/**
 * @typedef {import('./contract.js').HostToolDescriptor} HostToolDescriptor
 * @typedef {{ tools: Array<Record<string, unknown>>; byName: Map<string, HostToolDescriptor> }} OfferedTools
 */

/** Look-around and back-references: the API's regex engine refuses them (invalid_json_schema). */
const UNSUPPORTED_PATTERN = /\(\?<?[=!]|\\[1-9]|\\k</;

/**
 * The copy of a host tool's schema sent to the API: a `pattern` the API cannot parse is left
 * out. Only the wire copy changes — the host still validates every call against its own schema.
 * @param {unknown} schema
 * @returns {unknown}
 */
export function wireSchema(schema) {
  if (Array.isArray(schema)) return schema.map(wireSchema);
  if (!isObject(schema)) return schema;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'pattern' && typeof value === 'string' && UNSUPPORTED_PATTERN.test(value)) continue;
    out[key] = key === 'properties' && isObject(value)
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, wireSchema(v)]))
      : wireSchema(value);
  }
  return out;
}

/**
 * Map host descriptors to the top-level `tools` array. A descriptor whose name
 * the route would refuse is left out (and so is unknown to the model).
 *
 * @param {readonly HostToolDescriptor[]} descriptors
 * @returns {OfferedTools | null}  null when nothing can be offered
 */
export function toResponsesTools(descriptors) {
  /** @type {Map<string, HostToolDescriptor>} */
  const byName = new Map();
  /** @type {Array<Record<string, unknown>>} */
  const functions = [];
  for (const d of descriptors) {
    if (!d || typeof d.name !== 'string' || !NAME_PATTERN.test(d.name) || byName.has(d.name)) continue;
    const { $schema: _dialect, ...raw } = isObject(d.inputSchema) ? d.inputSchema : { type: 'object' };
    const parameters = /** @type {Record<string, unknown>} */ (wireSchema(raw));
    byName.set(d.name, d);
    functions.push({
      type: 'function',
      name: d.name,
      description: typeof d.description === 'string' ? d.description : '',
      parameters,
      strict: fitsStrictMode(parameters),
    });
  }
  if (functions.length === 0) return null;
  return {
    byName,
    tools: [{
      type: 'namespace',
      name: TOOL_NAMESPACE,
      description: namespaceDescription([...byName.keys()]),
      tools: functions,
    }],
  };
}

/**
 * @param {unknown} value
 * @param {string} type
 */
function hasType(value, type) {
  switch (type) {
    case 'object': return isObject(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return true;
  }
}

/**
 * Check a value against the JSON Schema subset host tools use: type, const,
 * enum, properties, required, additionalProperties, items, anyOf/oneOf/allOf.
 * Other keywords are left to the host.
 *
 * @param {unknown} schema
 * @param {unknown} value
 * @param {string} [at]
 * @returns {string | null}  a short reason, or null when the value fits
 */
export function schemaViolation(schema, value, at = 'input') {
  if (!isObject(schema)) return null;
  if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) return `${at} has the wrong value`;
  if (Array.isArray(schema.enum) && !schema.enum.some((v) => JSON.stringify(v) === JSON.stringify(value))) {
    return `${at} is not one of the allowed values`;
  }
  const types = typeof schema.type === 'string' ? [schema.type] : Array.isArray(schema.type) ? schema.type : null;
  if (types && !types.some((t) => typeof t === 'string' && hasType(value, t))) return `${at} must be ${types.join(' or ')}`;
  for (const key of ['anyOf', 'oneOf']) {
    const list = schema[key];
    if (Array.isArray(list) && list.length > 0 && !list.some((s) => schemaViolation(s, value, at) === null)) {
      return `${at} matches none of the allowed shapes`;
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const s of schema.allOf) {
      const v = schemaViolation(s, value, at);
      if (v) return v;
    }
  }
  if (isObject(value)) {
    const props = isObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === 'string' && !Object.prototype.hasOwnProperty.call(value, key)) return `${at}.${key} is required`;
      }
    }
    for (const [key, v] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        const bad = schemaViolation(props[key], v, `${at}.${key}`);
        if (bad) return bad;
      } else if (schema.additionalProperties === false) {
        return `${at}.${key} is not allowed`;
      } else if (isObject(schema.additionalProperties)) {
        const bad = schemaViolation(schema.additionalProperties, v, `${at}.${key}`);
        if (bad) return bad;
      }
    }
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    for (let i = 0; i < value.length; i += 1) {
      const bad = schemaViolation(schema.items, value[i], `${at}[${i}]`);
      if (bad) return bad;
    }
  }
  return null;
}
