# Autotouch AI Outbound Action

Official GitHub Action for **[Autotouch AI](https://www.autotouch.ai)** — sync B2B leads and companies directly from GitHub Actions workflows with zero external runtime dependencies.

Autotouch is the AI-first sales engagement platform that brings all the right outbound context into one place for growing sales teams. Account research, buying signals, verified emails and mobiles, multichannel sequences, a parallel dialer, and CRM history live together so AI agents and reps work from the full picture, whether you automate outreach or have reps review and approve drafts.

- Website: [https://www.autotouch.ai](https://www.autotouch.ai)
- API Quickstart: [https://www.autotouch.ai/docs/api/quickstart](https://www.autotouch.ai/docs/api/quickstart)
- Integrations: [https://www.autotouch.ai/integrations](https://www.autotouch.ai/integrations)
- Autotouch App: [https://app.autotouch.ai](https://app.autotouch.ai)

---

## Supported Operations

| Operation | HTTP Endpoint | Description |
| --- | --- | --- |
| `auth_check` | `GET /auth/check` | Verify API key credentials and active workspace user. |
| `create_lead` | `POST /leads/` | Create a new lead in Autotouch. |
| `upsert_lead` | `POST /leads/query` → `PUT /leads/{id}` or `POST /leads/` | Search by exact email; update the existing lead if found, or create a new lead. |
| `find_lead` | `GET /leads/{id}` or `POST /leads/query` | Look up a lead by exact Lead ID or search query (email, name, title, company). |
| `create_company` | `POST /companies/` | Create a new company record in Autotouch. |
| `find_company` | `GET /companies/{id}` or `POST /companies/query` | Look up a company by exact Company ID, domain, or name. |

## Authentication

Create a scoped Developer API Key in **[Autotouch Settings → Developer API Keys](https://app.autotouch.ai)** (see the [API Quickstart](https://www.autotouch.ai/docs/api/quickstart) for required scopes: `leads:read`, `leads:write`, `companies:read`, `companies:write`), then store it as a repository or organization secret named `AUTOTOUCH_API_KEY`.

The action masks `api_key` in GitHub Actions logs automatically using `::add-mask::`.

---

## Workflow Examples

### 1. Sync a form signup or inbound webhook lead (upsert)

Use `repository_dispatch` or `workflow_dispatch` to upsert a lead whenever a prospect submits a demo form, signs up for a product event, or triggers an external webhook:

```yaml
name: Sync Inbound Lead to Autotouch

on:
  repository_dispatch:
    types: [inbound-signup]

jobs:
  sync-lead:
    runs-on: ubuntu-latest
    steps:
      - name: Upsert lead in Autotouch
        id: autotouch
        uses: Autotouch-AI/autotouch-action@v1
        with:
          api_key: ${{ secrets.AUTOTOUCH_API_KEY }}
          operation: upsert_lead
          email: ${{ github.event.client_payload.email }}
          first_name: ${{ github.event.client_payload.first_name }}
          last_name: ${{ github.event.client_payload.last_name }}
          title: ${{ github.event.client_payload.title }}
          company_name: ${{ github.event.client_payload.company_name }}
          company_domain: ${{ github.event.client_payload.company_domain }}
          lead_status: qualified
          notes: "Source: ${{ github.event.client_payload.source }}"

      - name: Print synced lead ID
        run: |
          echo "Lead ID: ${{ steps.autotouch.outputs.id }}"
          echo "Updated existing lead: ${{ steps.autotouch.outputs.found }}"
```

### 2. Find or create a company, then sync a contact

Look up an account by domain before creating it, and chain the outputs into subsequent steps:

```yaml
name: Ensure Account and Contact in Autotouch

on:
  workflow_dispatch:
    inputs:
      company_name:
        required: true
      company_domain:
        required: true
      contact_email:
        required: true
      contact_first_name:
        required: false

jobs:
  sync-account:
    runs-on: ubuntu-latest
    steps:
      - name: Find existing company
        id: find_company
        uses: Autotouch-AI/autotouch-action@v1
        with:
          api_key: ${{ secrets.AUTOTOUCH_API_KEY }}
          operation: find_company
          domain: ${{ inputs.company_domain }}

      - name: Create company if missing
        if: steps.find_company.outputs.found != 'true'
        id: create_company
        uses: Autotouch-AI/autotouch-action@v1
        with:
          api_key: ${{ secrets.AUTOTOUCH_API_KEY }}
          operation: create_company
          name: ${{ inputs.company_name }}
          domain: ${{ inputs.company_domain }}

      - name: Upsert lead at company
        uses: Autotouch-AI/autotouch-action@v1
        with:
          api_key: ${{ secrets.AUTOTOUCH_API_KEY }}
          operation: upsert_lead
          email: ${{ inputs.contact_email }}
          first_name: ${{ inputs.contact_first_name }}
          company_name: ${{ inputs.company_name }}
          company_domain: ${{ inputs.company_domain }}
```

### 3. Pass structured JSON payloads (release or repository signals)

Combine `payload_json` with individual field overrides to forward JSON data from upstream scripts or GitHub events:

```yaml
- name: Create lead from JSON payload
  uses: Autotouch-AI/autotouch-action@v1
  with:
    api_key: ${{ secrets.AUTOTOUCH_API_KEY }}
    operation: create_lead
    payload_json: ${{ steps.extract.outputs.lead_json }}
    lead_status: new
    notes: "Tagged from release ${{ github.ref_name }}"
```

### 4. Verify API credentials in CI

```yaml
- name: Check Autotouch API authentication
  uses: Autotouch-AI/autotouch-action@v1
  with:
    api_key: ${{ secrets.AUTOTOUCH_API_KEY }}
    operation: auth_check
```

---

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api_key` | Yes | — | Autotouch Developer API Key (store as a GitHub secret). |
| `operation` | Yes | — | One of `auth_check`, `create_lead`, `upsert_lead`, `find_lead`, `create_company`, `find_company`. |
| `base_url` | No | `https://app.autotouch.ai/api` | Autotouch API base URL. |
| `payload_json` | No | — | Optional JSON object of lead or company fields; explicit field inputs override matching keys. |
| `lead_id` | No | — | Exact Lead ID for `find_lead` (takes precedence over `search`). |
| `company_id` | No | — | Exact Company ID for `find_company` (takes precedence over `search`). |
| `search` | No | — | Search query for `find_lead` or `find_company`. |
| `qualified_only` | No | `false` | Restrict `find_company` search to qualified companies (`true` or `false`). |
| `fail_if_not_found` | No | `false` | Fail the step if `find_lead` or `find_company` returns no match (`true` or `false`). |
| `email` | No | — | Lead email address (required for `upsert_lead`; fallback search for `find_lead`). |
| `first_name` | No | — | Lead first name. |
| `last_name` | No | — | Lead last name. |
| `title` | No | — | Lead job title. |
| `company_name` | No | — | Lead company name (`create_lead`, `upsert_lead`). |
| `company_domain` | No | — | Lead company website domain (`create_lead`, `upsert_lead`). |
| `phone_number` | No | — | Lead phone number. |
| `lead_status` | No | — | Lead status (`new`, `qualified`, `contacting`, `converted`, `customer`, `unqualified`, `bad_data`, `nurture`, `do_not_contact`). |
| `notes` | No | — | Lead notes. |
| `name` | No | — | Company name (`create_company`; fallback search for `find_company`). |
| `domain` | No | — | Company website domain (`create_company`; fallback search for `find_company`). |
| `industry` | No | — | Company industry (`create_company`). |
| `employee_count` | No | — | Company employee count or size range, e.g. `"50"` or `"11-50"` (`create_company`). |
| `phone` | No | — | Company phone number (`create_company`). |
| `linkedin_url` | No | — | LinkedIn profile URL (lead) or company LinkedIn URL (company). |
| `city` | No | — | City (lead or company). |
| `state` | No | — | State or region (lead or company). |
| `country` | No | — | Country (lead or company). |

## Outputs

| Output | Description |
| --- | --- |
| `id` | Record ID returned by Autotouch (empty string if not found). |
| `record_json` | Full JSON response object from Autotouch (or `{}` if not found). |
| `found` | `"true"` or `"false"`. For `upsert_lead`, `"true"` means an existing lead was found and updated, and `"false"` means a new lead was created. |
| `operation` | Name of the operation executed by the step. |

---

## Development & Testing

This action runs directly on Node.js 20+ using built-in `fetch`, with zero external dependencies.

```bash
npm test
```

## More Resources

- Explore [Autotouch AI](https://www.autotouch.ai) and [Autotouch Integrations](https://www.autotouch.ai/integrations) (Attio, HubSpot, Salesforce, REST API, CLI, and MCP server)
- Read the [Autotouch API Quickstart](https://www.autotouch.ai/docs/api/quickstart)
- Open the [Autotouch App](https://app.autotouch.ai)

## License

MIT © [Autotouch AI](https://www.autotouch.ai)
