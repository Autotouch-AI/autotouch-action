'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const action = require('../dist/index.js');

function runCli(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'dist', 'index.js')], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

function makeMockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const parsedBody = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, headers: init.headers || {}, body: parsedBody });

    const handler = routes.shift();
    if (!handler) {
      throw new Error(`Unexpected fetch call: ${method} ${url}`);
    }
    const res =
      typeof handler === 'function'
        ? handler({ url, method, headers: init.headers, body: parsedBody })
        : handler;
    const status = res.status ?? 200;
    const ok = status >= 200 && status < 300;
    const textBody =
      typeof res.body === 'string' ? res.body : res.body === undefined ? '' : JSON.stringify(res.body);
    return {
      ok,
      status,
      text: async () => textBody,
    };
  };
  return { fetchImpl, calls };
}

function parseGithubOutputFile(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  const result = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line) {
      i += 1;
      continue;
    }
    const match = line.match(/^([^<]+)<<(.+)$/);
    assert.ok(match, `Expected delimiter line, got: ${line}`);
    const key = match[1];
    const delimiter = match[2];
    const valueLines = [];
    i += 1;
    while (i < lines.length && lines[i] !== delimiter) {
      valueLines.push(lines[i]);
      i += 1;
    }
    assert.equal(lines[i], delimiter, `Missing closing delimiter ${delimiter}`);
    result[key] = valueLines.join('\n');
    i += 1;
  }
  return result;
}

test('auth_check calls GET /auth/check with Bearer header', async () => {
  const { fetchImpl, calls } = makeMockFetch([
    {
      status: 200,
      body: { user_id: 'user_123', email: 'ops@example.com', organization_id: 'org_456' },
    },
  ]);

  const out = await action.executeOperation(
    { api_key: 'test-token-123', operation: 'auth_check' },
    { fetchImpl }
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, 'https://app.autotouch.ai/api/auth/check');
  assert.equal(calls[0].headers.Authorization, 'Bearer test-token-123');
  assert.equal(out.operation, 'auth_check');
  assert.equal(out.found, 'true');
  assert.equal(out.id, 'user_123');
  assert.equal(JSON.parse(out.record_json).email, 'ops@example.com');
});

test('create_lead merges payload_json with explicit input overrides', async () => {
  const { fetchImpl, calls } = makeMockFetch([
    {
      status: 201,
      body: {
        id: 'lead_001',
        email: 'alex@acme.example',
        first_name: 'Alex',
        title: 'VP Sales',
        notes: 'Line 1\nLine 2',
      },
    },
  ]);

  const out = await action.executeOperation(
    {
      api_key: 'test-token-123',
      operation: 'create_lead',
      payload_json: JSON.stringify({
        email: 'alex@acme.example',
        first_name: 'OldName',
        notes: 'Line 1\nLine 2',
      }),
      first_name: 'Alex',
      title: 'VP Sales',
      last_name: '',
    },
    { fetchImpl }
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, 'https://app.autotouch.ai/api/leads/');
  assert.deepEqual(calls[0].body, {
    email: 'alex@acme.example',
    first_name: 'Alex',
    title: 'VP Sales',
    notes: 'Line 1\nLine 2',
  });
  assert.equal(out.id, 'lead_001');
  assert.equal(out.found, 'true');
  assert.equal(out.operation, 'create_lead');
});

test('upsert_lead updates scalar fields via PUT /leads/{id} and phone via contact-channels', async () => {
  const { fetchImpl, calls } = makeMockFetch([
    {
      status: 200,
      body: {
        leads: [
          {
            id: 'lead_other',
            email_addresses: [{ address: 'alex+other@acme.example', type: 'work' }],
          },
          {
            id: 'lead_exact',
            email_addresses: [{ address: 'Alex@Acme.Example', type: 'work' }],
          },
        ],
      },
    },
    {
      status: 200,
      body: {
        id: 'lead_exact',
        title: 'CRO',
      },
    },
    {
      status: 200,
      body: {
        id: 'lead_exact',
        title: 'CRO',
        phone_numbers: [{ number: '+15551234567' }],
      },
    },
  ]);

  const out = await action.executeOperation(
    {
      api_key: 'test-token-123',
      operation: 'upsert_lead',
      email: 'alex@acme.example',
      title: 'CRO',
      phone_number: '+15551234567',
    },
    { fetchImpl }
  );

  assert.equal(calls.length, 3);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, 'https://app.autotouch.ai/api/leads/query');
  assert.deepEqual(calls[0].body, {
    search: 'alex@acme.example',
    pagination: { limit: 25 },
  });
  assert.equal(calls[1].method, 'PUT');
  assert.equal(calls[1].url, 'https://app.autotouch.ai/api/leads/lead_exact');
  assert.deepEqual(calls[1].body, { title: 'CRO' });
  assert.equal(calls[2].method, 'POST');
  assert.equal(calls[2].url, 'https://app.autotouch.ai/api/leads/lead_exact/contact-channels');
  assert.deepEqual(calls[2].body, { phones: ['+15551234567'] });
  assert.equal(out.id, 'lead_exact');
  assert.equal(out.found, 'true');
  assert.equal(out.operation, 'upsert_lead');
});

test('upsert_lead creates a new lead when query returns no exact email match', async () => {
  const { fetchImpl, calls } = makeMockFetch([
    {
      status: 200,
      body: {
        leads: [{ id: 'lead_partial', email: 'alex.smith@acme.example' }],
      },
    },
    {
      status: 201,
      body: {
        id: 'lead_new',
        email: 'alex@acme.example',
        first_name: 'Alex',
      },
    },
  ]);

  const out = await action.executeOperation(
    {
      api_key: 'test-token-123',
      operation: 'upsert_lead',
      email: 'alex@acme.example',
      first_name: 'Alex',
    },
    { fetchImpl }
  );

  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].url, 'https://app.autotouch.ai/api/leads/');
  assert.equal(out.id, 'lead_new');
  assert.equal(out.found, 'false');
  assert.equal(out.operation, 'upsert_lead');
});

test('find_lead supports lead_id lookup and handles 404 gracefully', async () => {
  const { fetchImpl, calls } = makeMockFetch([
    { status: 200, body: { id: 'lead_77', email: 'pat@acme.example' } },
    { status: 404, body: { detail: 'Lead not found' } },
    { status: 404, body: { detail: 'Lead not found' } },
  ]);

  const found = await action.executeOperation(
    { api_key: 'test-token-123', operation: 'find_lead', lead_id: 'lead_77' },
    { fetchImpl }
  );
  assert.equal(found.id, 'lead_77');
  assert.equal(found.found, 'true');
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, 'https://app.autotouch.ai/api/leads/lead_77');

  const missing = await action.executeOperation(
    { api_key: 'test-token-123', operation: 'find_lead', lead_id: 'lead_missing' },
    { fetchImpl }
  );
  assert.equal(missing.id, '');
  assert.equal(missing.found, 'false');
  assert.equal(missing.record_json, '{}');

  await assert.rejects(
    () =>
      action.executeOperation(
        {
          api_key: 'test-token-123',
          operation: 'find_lead',
          lead_id: 'lead_missing',
          fail_if_not_found: 'true',
        },
        { fetchImpl }
      ),
    /Lead not found/
  );
});

test('find_lead searches by email fallback and prefers exact email match', async () => {
  const { fetchImpl, calls } = makeMockFetch([
    {
      status: 200,
      body: {
        leads: [
          { id: 'lead_1', email_addresses: [{ address: 'other.sam@acme.example' }] },
          { id: 'lead_2', email_addresses: [{ address: 'sam@acme.example' }] },
        ],
      },
    },
  ]);

  const out = await action.executeOperation(
    { api_key: 'test-token-123', operation: 'find_lead', email: 'sam@acme.example' },
    { fetchImpl }
  );

  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, 'https://app.autotouch.ai/api/leads/query');
  assert.equal(out.id, 'lead_2');
  assert.equal(out.found, 'true');
});

test('create_company posts to /companies/ with string employee_count coercion', async () => {
  const { fetchImpl, calls } = makeMockFetch([
    {
      status: 201,
      body: {
        id: 'comp_100',
        name: 'Acme Software',
        domain: 'acme.example',
        employee_count: '85',
      },
    },
  ]);

  const out = await action.executeOperation(
    {
      api_key: 'test-token-123',
      operation: 'create_company',
      payload_json: JSON.stringify({ employee_count: 85 }),
      name: 'Acme Software',
      domain: 'acme.example',
      industry: 'Software',
    },
    { fetchImpl }
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, 'https://app.autotouch.ai/api/companies/');
  assert.deepEqual(calls[0].body, {
    name: 'Acme Software',
    domain: 'acme.example',
    employee_count: '85',
    industry: 'Software',
  });
  assert.equal(out.id, 'comp_100');
  assert.equal(out.found, 'true');
  assert.equal(out.operation, 'create_company');
});

test('find_company supports company_id and query with exact domain preference', async () => {
  const { fetchImpl, calls } = makeMockFetch([
    {
      status: 200,
      body: { id: 'comp_1', name: 'Beta Co', domain: 'beta.example' },
    },
    {
      status: 200,
      body: {
        companies: [
          { id: 'comp_sub', name: 'Acme Labs', domain: 'labs.acme.example' },
          { id: 'comp_exact', name: 'Acme Inc', domain: 'https://www.acme.example/' },
        ],
      },
    },
  ]);

  const byId = await action.executeOperation(
    { api_key: 'test-token-123', operation: 'find_company', company_id: 'comp_1' },
    { fetchImpl }
  );
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, 'https://app.autotouch.ai/api/companies/comp_1');
  assert.equal(byId.id, 'comp_1');
  assert.equal(byId.found, 'true');

  const byDomain = await action.executeOperation(
    {
      api_key: 'test-token-123',
      operation: 'find_company',
      domain: 'acme.example',
      qualified_only: 'true',
    },
    { fetchImpl }
  );
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].url, 'https://app.autotouch.ai/api/companies/query');
  assert.deepEqual(calls[1].body, {
    search: 'acme.example',
    qualified_only: true,
    limit: 25,
  });
  assert.equal(byDomain.id, 'comp_exact');
  assert.equal(byDomain.found, 'true');
});

test('API error extraction handles FastAPI detail arrays, objects, strings, and plain text', async () => {
  const { fetchImpl } = makeMockFetch([
    {
      status: 422,
      body: {
        detail: [
          { loc: ['body', 'email'], msg: 'Field required' },
          { msg: 'Invalid email' },
        ],
      },
    },
    {
      status: 400,
      body: {
        detail: {
          error: 'bad_field',
          message: 'Unsupported field',
          fields: ['foo'],
        },
      },
    },
    { status: 401, body: { detail: 'Invalid API key' } },
    { status: 502, body: 'Bad Gateway' },
  ]);

  await assert.rejects(
    () =>
      action.executeOperation(
        { api_key: 'test-token-123', operation: 'create_lead', email: 'bad' },
        { fetchImpl }
      ),
    /Autotouch API error \(422\): email: Field required; Invalid email/
  );

  await assert.rejects(
    () =>
      action.executeOperation(
        { api_key: 'test-token-123', operation: 'auth_check' },
        { fetchImpl }
      ),
    /Autotouch API error \(400\): Unsupported field \[foo\]/
  );

  await assert.rejects(
    () =>
      action.executeOperation(
        { api_key: 'test-token-123', operation: 'auth_check' },
        { fetchImpl }
      ),
    /Autotouch API error \(401\): Invalid API key/
  );

  await assert.rejects(
    () =>
      action.executeOperation(
        { api_key: 'test-token-123', operation: 'auth_check' },
        { fetchImpl }
      ),
    /Autotouch API error \(502\): Bad Gateway/
  );
});

test('input validation rejects missing api_key, bad operation, bad payload_json, empty company', async () => {
  await assert.rejects(() => action.executeOperation({ operation: 'auth_check' }), /api_key/);
  await assert.rejects(
    () => action.executeOperation({ api_key: 'k', operation: 'drop_table' }),
    /Unsupported operation/
  );
  await assert.rejects(
    () =>
      action.executeOperation({
        api_key: 'k',
        operation: 'create_lead',
        payload_json: '[1,2,3]',
      }),
    /expected a JSON object/
  );
  await assert.rejects(
    () => action.executeOperation({ api_key: 'k', operation: 'create_company', industry: 'SaaS' }),
    /create_company requires at least one of/
  );
  await assert.rejects(
    () => action.executeOperation({ api_key: 'k', operation: 'upsert_lead', first_name: 'NoEmail' }),
    /upsert_lead requires an email/
  );
});

test('runAction masks api_key and writes safe multiline GITHUB_OUTPUT', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotouch-action-test-'));
  const outputPath = path.join(tmpDir, 'github_output.txt');
  fs.writeFileSync(outputPath, '', 'utf8');

  const stdoutChunks = [];
  const stdout = { write: (chunk) => stdoutChunks.push(chunk) };
  const { fetchImpl } = makeMockFetch([
    {
      status: 201,
      body: {
        id: 'lead_multiline',
        notes: 'First line\nSecond line\nThird line',
      },
    },
  ]);

  try {
    await action.runAction({
      env: {
        INPUT_API_KEY: 'super-secret-value',
        INPUT_OPERATION: 'create_lead',
        INPUT_NOTES: 'First line\nSecond line\nThird line',
        GITHUB_OUTPUT: outputPath,
      },
      fetchImpl,
      stdout,
    });

    assert.ok(stdoutChunks.join('').includes('::add-mask::super-secret-value\n'));
    const parsed = parseGithubOutputFile(outputPath);
    assert.equal(parsed.id, 'lead_multiline');
    assert.equal(parsed.found, 'true');
    assert.equal(parsed.operation, 'create_lead');
    assert.equal(JSON.parse(parsed.record_json).notes, 'First line\nSecond line\nThird line');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI execution writes GITHUB_OUTPUT on success and emits ::error:: on failure', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/auth/check' && req.method === 'GET') {
      if (req.headers.authorization === 'Bearer valid-key-xyz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ user_id: 'u_999', email: 'ci@example.com' }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Unauthorized token bad-secret-key' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ detail: 'Not found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotouch-action-cli-'));
  const outputPath = path.join(tmpDir, 'github_output.txt');
  fs.writeFileSync(outputPath, '', 'utf8');

  try {
    const okRun = await runCli({
      INPUT_API_KEY: 'valid-key-xyz',
      INPUT_OPERATION: 'auth_check',
      INPUT_BASE_URL: baseUrl,
      GITHUB_OUTPUT: outputPath,
    });
    assert.equal(okRun.status, 0, okRun.stdout + okRun.stderr);
    assert.ok(okRun.stdout.includes('::add-mask::valid-key-xyz'));
    const parsed = parseGithubOutputFile(outputPath);
    assert.equal(parsed.id, 'u_999');
    assert.equal(parsed.found, 'true');
    assert.equal(parsed.operation, 'auth_check');

    const failRun = await runCli({
      INPUT_API_KEY: 'bad-secret-key',
      INPUT_OPERATION: 'auth_check',
      INPUT_BASE_URL: baseUrl,
    });
    assert.equal(failRun.status, 1);
    assert.ok(failRun.stdout.includes('::error::'));
    assert.ok(!failRun.stdout.includes('Unauthorized token bad-secret-key'));
    assert.ok(failRun.stdout.includes('Unauthorized token ***'));
  } finally {
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
