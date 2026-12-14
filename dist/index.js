'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

const DEFAULT_BASE_URL = 'https://app.autotouch.ai/api';
const USER_AGENT = 'autotouch-github-action/1.0.0';

const VALID_OPERATIONS = new Set([
  'auth_check',
  'create_lead',
  'upsert_lead',
  'find_lead',
  'create_company',
  'find_company',
]);

const LEAD_FIELD_KEYS = [
  'email',
  'first_name',
  'last_name',
  'title',
  'company_name',
  'company_domain',
  'linkedin_url',
  'phone_number',
  'city',
  'state',
  'country',
  'lead_status',
  'notes',
];

const CONTACT_CHANNEL_UPDATE_FIELDS = new Set([
  'email_addresses',
  'phone_numbers',
  'emailAddresses',
  'phoneNumbers',
  'emails',
  'phones',
  'email',
  'business_email',
  'primary_email',
  'email_status',
  'email_verified',
  'mobile_number',
  'primary_phone',
  'phone',
  'phone_number',
]);

const COMPANY_FIELD_KEYS = [
  'name',
  'domain',
  'industry',
  'employee_count',
  'phone',
  'linkedin_url',
  'city',
  'state',
  'country',
];

class AutotouchApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = 'AutotouchApiError';
    this.status = status;
    this.data = data;
  }
}

function escapeCommandValue(value) {
  return String(value ?? '')
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

function maskSecret(secret, stdout = process.stdout) {
  if (!secret || typeof secret !== 'string') return;
  for (const line of secret.split(/\r?\n/)) {
    if (line) {
      stdout.write(`::add-mask::${line}\n`);
    }
  }
}

function emitError(message, stdout = process.stdout) {
  stdout.write(`::error::${escapeCommandValue(message)}\n`);
}

function getInput(name, env = process.env) {
  const key = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  const raw = env[key];
  return typeof raw === 'string' ? raw.trim() : '';
}

function parseBoolean(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  throw new Error(`Invalid boolean input value: "${value}". Expected "true" or "false".`);
}

function parsePayloadJson(raw) {
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid payload_json: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid payload_json: expected a JSON object.');
  }
  return { ...parsed };
}

function stripEmpty(obj) {
  const cleaned = {};
  for (const [key, value] of Object.entries(obj || {})) {
    if (value !== undefined && value !== null && value !== '') {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

function normalizeBaseUrl(rawUrl) {
  const url = (rawUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    throw new Error(`Invalid base_url: "${rawUrl}". Must start with http:// or https://.`);
  }
  return url;
}

function normalizeDomain(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '');
}

function extractRecordId(record) {
  if (!record || typeof record !== 'object') return '';
  const candidate = record.id ?? record._id ?? record.user_id ?? '';
  return candidate === undefined || candidate === null ? '' : String(candidate);
}

function extractLeadEmails(lead) {
  const found = [];
  if (!lead || typeof lead !== 'object') return found;
  for (const scalarKey of ['email', 'primary_email']) {
    if (typeof lead[scalarKey] === 'string' && lead[scalarKey].trim()) {
      found.push(lead[scalarKey].trim().toLowerCase());
    }
  }
  for (const listKey of ['email_addresses', 'emails']) {
    const list = lead[listKey];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) {
        found.push(item.trim().toLowerCase());
      } else if (item && typeof item === 'object') {
        const addr = item.address || item.email || item.value;
        if (typeof addr === 'string' && addr.trim()) {
          found.push(addr.trim().toLowerCase());
        }
      }
    }
  }
  return found;
}

function leadMatchesEmail(lead, email) {
  const target = String(email || '').trim().toLowerCase();
  if (!target) return false;
  return extractLeadEmails(lead).includes(target);
}

function extractErrorMessage(status, data, rawText) {
  if (data && typeof data === 'object') {
    if (Array.isArray(data.detail) && data.detail.length > 0) {
      const msgs = data.detail
        .map((item) => {
          if (item && typeof item === 'object') {
            const loc = Array.isArray(item.loc)
              ? item.loc.filter((part) => part !== 'body').join('.')
              : '';
            const msg = item.msg || JSON.stringify(item);
            return loc ? `${loc}: ${msg}` : msg;
          }
          return String(item);
        })
        .filter(Boolean);
      if (msgs.length > 0) {
        return `Autotouch API error (${status}): ${msgs.join('; ')}`;
      }
    }
    if (typeof data.detail === 'string' && data.detail.trim()) {
      return `Autotouch API error (${status}): ${data.detail.trim()}`;
    }
    if (data.detail && typeof data.detail === 'object') {
      const msg = data.detail.message || data.detail.error;
      if (typeof msg === 'string' && msg.trim()) {
        const fields = Array.isArray(data.detail.fields) && data.detail.fields.length > 0
          ? ` [${data.detail.fields.join(', ')}]`
          : '';
        return `Autotouch API error (${status}): ${msg.trim()}${fields}`;
      }
    }
    if (typeof data.message === 'string' && data.message.trim()) {
      return `Autotouch API error (${status}): ${data.message.trim()}`;
    }
    if (typeof data.error === 'string' && data.error.trim()) {
      return `Autotouch API error (${status}): ${data.error.trim()}`;
    }
  }
  if (typeof rawText === 'string' && rawText.trim()) {
    return `Autotouch API error (${status}): ${rawText.trim().slice(0, 300)}`;
  }
  return `Autotouch API request failed with HTTP ${status}`;
}

async function apiRequest({ baseUrl, apiKey, method, path, body, fetchImpl = globalThis.fetch }) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Global fetch is unavailable. Node.js 20+ is required.');
  }

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
    'User-Agent': USER_AGENT,
  };

  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const url = `${baseUrl}${path}`;
  const response = await fetchImpl(url, init);
  const rawText = await response.text();

  let data = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const message = extractErrorMessage(response.status, data, rawText);
    throw new AutotouchApiError(message, response.status, data);
  }

  return data;
}

function buildLeadPayload(inputs) {
  const payload = parsePayloadJson(inputs.payload_json);
  for (const key of LEAD_FIELD_KEYS) {
    if (inputs[key] !== undefined && inputs[key] !== '') {
      payload[key] = inputs[key];
    }
  }
  return stripEmpty(payload);
}

function buildCompanyPayload(inputs) {
  const payload = parsePayloadJson(inputs.payload_json);
  for (const key of COMPANY_FIELD_KEYS) {
    if (inputs[key] !== undefined && inputs[key] !== '') {
      payload[key] = inputs[key];
    }
  }
  if (payload.employee_count !== undefined && payload.employee_count !== null && payload.employee_count !== '') {
    payload.employee_count = String(payload.employee_count).trim();
  }
  return stripEmpty(payload);
}

function splitLeadUpdatePayload(body) {
  const scalarUpdates = {};
  const phones = [];
  for (const [key, value] of Object.entries(body || {})) {
    if (CONTACT_CHANNEL_UPDATE_FIELDS.has(key)) {
      if (key === 'phone_number' || key === 'phone' || key === 'mobile_number' || key === 'primary_phone') {
        if (typeof value === 'string' && value.trim()) {
          phones.push(value.trim());
        }
      }
      continue;
    }
    scalarUpdates[key] = value;
  }
  return { scalarUpdates, phones };
}

function readAllInputs(env = process.env) {
  const keys = [
    'api_key',
    'operation',
    'base_url',
    'payload_json',
    'lead_id',
    'company_id',
    'search',
    'qualified_only',
    'fail_if_not_found',
    ...LEAD_FIELD_KEYS,
    ...COMPANY_FIELD_KEYS,
  ];
  const inputs = {};
  for (const key of new Set(keys)) {
    inputs[key] = getInput(key, env);
  }
  return inputs;
}

async function executeOperation(inputs, { fetchImpl = globalThis.fetch } = {}) {
  const apiKey = (inputs.api_key || '').trim();
  if (!apiKey) {
    throw new Error('Missing required input: api_key');
  }

  const operation = (inputs.operation || '').trim().toLowerCase();
  if (!operation) {
    throw new Error('Missing required input: operation');
  }
  if (!VALID_OPERATIONS.has(operation)) {
    throw new Error(
      `Unsupported operation "${operation}". Valid operations: ${Array.from(VALID_OPERATIONS).join(', ')}.`
    );
  }

  const baseUrl = normalizeBaseUrl(inputs.base_url);
  const failIfNotFound = parseBoolean(inputs.fail_if_not_found, false);

  const req = (method, path, body) =>
    apiRequest({ baseUrl, apiKey, method, path, body, fetchImpl });

  if (operation === 'auth_check') {
    const data = (await req('GET', '/auth/check')) || {};
    return {
      id: extractRecordId(data),
      record_json: JSON.stringify(data),
      found: 'true',
      operation,
    };
  }

  if (operation === 'create_lead') {
    const body = buildLeadPayload(inputs);
    if (Object.keys(body).length === 0) {
      throw new Error('create_lead requires at least one lead field (such as email or first_name).');
    }
    const created = (await req('POST', '/leads/', body)) || {};
    return {
      id: extractRecordId(created),
      record_json: JSON.stringify(created),
      found: 'true',
      operation,
    };
  }

  if (operation === 'upsert_lead') {
    const body = buildLeadPayload(inputs);
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    if (!email) {
      throw new Error('upsert_lead requires an email (via input "email" or inside "payload_json").');
    }
    body.email = email;

    const queryResult = (await req('POST', '/leads/query', {
      search: email,
      pagination: { limit: 25 },
    })) || {};
    const leads = Array.isArray(queryResult.leads) ? queryResult.leads : [];
    const existing = leads.find((lead) => leadMatchesEmail(lead, email));

    if (existing) {
      const existingId = extractRecordId(existing);
      if (!existingId) {
        throw new Error('Matched an existing lead during upsert_lead, but the record had no ID.');
      }

      const { scalarUpdates, phones } = splitLeadUpdatePayload(body);
      let latest = existing;

      if (Object.keys(scalarUpdates).length > 0) {
        latest = (await req('PUT', `/leads/${encodeURIComponent(existingId)}`, scalarUpdates)) || latest;
      }
      if (phones.length > 0) {
        latest =
          (await req('POST', `/leads/${encodeURIComponent(existingId)}/contact-channels`, {
            phones,
          })) || latest;
      }

      return {
        id: extractRecordId(latest) || existingId,
        record_json: JSON.stringify(latest),
        found: 'true',
        operation,
      };
    }

    const created = (await req('POST', '/leads/', body)) || {};
    return {
      id: extractRecordId(created),
      record_json: JSON.stringify(created),
      found: 'false',
      operation,
    };
  }

  if (operation === 'find_lead') {
    const leadId = (inputs.lead_id || '').trim();
    if (leadId) {
      try {
        const record = await req('GET', `/leads/${encodeURIComponent(leadId)}`);
        if (record && typeof record === 'object') {
          return {
            id: extractRecordId(record) || leadId,
            record_json: JSON.stringify(record),
            found: 'true',
            operation,
          };
        }
      } catch (err) {
        if (err instanceof AutotouchApiError && err.status === 404) {
          if (failIfNotFound) {
            throw new Error(`Lead not found for lead_id "${leadId}".`);
          }
          return { id: '', record_json: '{}', found: 'false', operation };
        }
        throw err;
      }
      if (failIfNotFound) {
        throw new Error(`Lead not found for lead_id "${leadId}".`);
      }
      return { id: '', record_json: '{}', found: 'false', operation };
    }

    const search = (inputs.search || inputs.email || '').trim();
    if (!search) {
      throw new Error('find_lead requires either "lead_id", "search", or "email".');
    }

    const queryResult = (await req('POST', '/leads/query', {
      search,
      pagination: { limit: 25 },
    })) || {};
    const leads = Array.isArray(queryResult.leads) ? queryResult.leads : [];
    const exactMatch = search.includes('@')
      ? leads.find((lead) => leadMatchesEmail(lead, search))
      : null;
    const match = exactMatch || leads[0] || null;

    if (!match) {
      if (failIfNotFound) {
        throw new Error(`Lead not found for search "${search}".`);
      }
      return { id: '', record_json: '{}', found: 'false', operation };
    }

    return {
      id: extractRecordId(match),
      record_json: JSON.stringify(match),
      found: 'true',
      operation,
    };
  }

  if (operation === 'create_company') {
    const body = buildCompanyPayload(inputs);
    const hasIdentity = [body.name, body.domain, body.linkedin_url].some(
      (v) => typeof v === 'string' && v.trim().length > 0
    );
    if (!hasIdentity) {
      throw new Error(
        'create_company requires at least one of "name", "domain", or "linkedin_url".'
      );
    }
    const created = (await req('POST', '/companies/', body)) || {};
    return {
      id: extractRecordId(created),
      record_json: JSON.stringify(created),
      found: 'true',
      operation,
    };
  }

  if (operation === 'find_company') {
    const companyId = (inputs.company_id || '').trim();
    if (companyId) {
      try {
        const record = await req('GET', `/companies/${encodeURIComponent(companyId)}`);
        if (record && typeof record === 'object') {
          return {
            id: extractRecordId(record) || companyId,
            record_json: JSON.stringify(record),
            found: 'true',
            operation,
          };
        }
      } catch (err) {
        if (err instanceof AutotouchApiError && err.status === 404) {
          if (failIfNotFound) {
            throw new Error(`Company not found for company_id "${companyId}".`);
          }
          return { id: '', record_json: '{}', found: 'false', operation };
        }
        throw err;
      }
      if (failIfNotFound) {
        throw new Error(`Company not found for company_id "${companyId}".`);
      }
      return { id: '', record_json: '{}', found: 'false', operation };
    }

    const search = (inputs.search || inputs.domain || inputs.name || '').trim();
    if (!search) {
      throw new Error('find_company requires either "company_id", "search", "domain", or "name".');
    }

    const qualifiedOnly = parseBoolean(inputs.qualified_only, false);
    const queryResult = (await req('POST', '/companies/query', {
      search,
      qualified_only: qualifiedOnly,
      limit: 25,
    })) || {};
    const companies = Array.isArray(queryResult.companies) ? queryResult.companies : [];
    const normalizedSearch = search.toLowerCase();
    const normalizedSearchDomain = normalizeDomain(search);

    const exactMatch = companies.find((company) => {
      if (!company || typeof company !== 'object') return false;
      const domainMatch =
        company.domain && normalizeDomain(company.domain) === normalizedSearchDomain;
      const nameMatch =
        typeof company.name === 'string' && company.name.trim().toLowerCase() === normalizedSearch;
      return Boolean(domainMatch || nameMatch);
    });
    const match = exactMatch || companies[0] || null;

    if (!match) {
      if (failIfNotFound) {
        throw new Error(`Company not found for search "${search}".`);
      }
      return { id: '', record_json: '{}', found: 'false', operation };
    }

    return {
      id: extractRecordId(match),
      record_json: JSON.stringify(match),
      found: 'true',
      operation,
    };
  }

  throw new Error(`Unhandled operation: ${operation}`);
}

function generateDelimiter(value) {
  const text = String(value ?? '');
  let delimiter;
  do {
    delimiter = `ghadelimiter_${crypto.randomBytes(12).toString('hex')}`;
  } while (text.includes(delimiter));
  return delimiter;
}

function formatGithubOutputEntry(key, value) {
  const stringValue = String(value ?? '');
  const delimiter = generateDelimiter(stringValue);
  return `${key}<<${delimiter}\n${stringValue}\n${delimiter}\n`;
}

function writeGithubOutput(outputs, outputPath = process.env.GITHUB_OUTPUT) {
  if (!outputPath) return '';
  let content = '';
  for (const [key, value] of Object.entries(outputs)) {
    content += formatGithubOutputEntry(key, value);
  }
  fs.appendFileSync(outputPath, content, 'utf8');
  return content;
}

async function runAction({
  env = process.env,
  fetchImpl = globalThis.fetch,
  stdout = process.stdout,
} = {}) {
  const inputs = readAllInputs(env);
  if (inputs.api_key) {
    maskSecret(inputs.api_key, stdout);
  }

  const outputs = await executeOperation(inputs, { fetchImpl });
  writeGithubOutput(outputs, env.GITHUB_OUTPUT);
  return outputs;
}

async function main() {
  const apiKey = getInput('api_key', process.env);
  try {
    const outputs = await runAction();
    process.stdout.write(
      `Autotouch action completed: operation=${outputs.operation} found=${outputs.found} id=${outputs.id || '(none)'}\n`
    );
  } catch (err) {
    let message = err instanceof Error ? err.message : String(err);
    if (apiKey && message.includes(apiKey)) {
      message = message.split(apiKey).join('***');
    }
    emitError(message);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  DEFAULT_BASE_URL,
  VALID_OPERATIONS,
  AutotouchApiError,
  maskSecret,
  emitError,
  getInput,
  parseBoolean,
  parsePayloadJson,
  stripEmpty,
  normalizeBaseUrl,
  normalizeDomain,
  extractRecordId,
  extractLeadEmails,
  leadMatchesEmail,
  splitLeadUpdatePayload,
  extractErrorMessage,
  apiRequest,
  buildLeadPayload,
  buildCompanyPayload,
  readAllInputs,
  executeOperation,
  formatGithubOutputEntry,
  writeGithubOutput,
  runAction,
};
