# zapier-lenz

Zapier integration for **Lenz** — document accuracy verification for automated publishing pipelines and editorial workflows. Lenz checks the facts, figures, and citations in your work so you can sign off or publish with confidence.

Whether a Zap handles AI-generated content, a client deliverable, or a research report, Lenz verifies factual statements against primary and authoritative sources (or your own reference documents), checks that cited links, papers, and statutes exist and support what's written, and checks internal figures, charts, and logical consistency. Every flagged issue comes back with its sources, reasoning, and suggested fixes, in structured fields a Zap can filter or route on.

[Installation](#installation) · [Actions](#actions) · [Checks and pricing](#checks-and-pricing) · [Findings and filter values](#findings-and-filter-values) · [Supplied sources, context, and exclusions](#supplied-sources-context-and-exclusions) · [Languages](#languages) · [Credentials](#credentials) · [Error handling and replays](#error-handling-and-replays) · [Example Zaps](#example-zaps) · [Legacy actions](#legacy-actions) · [Building and pushing](#building-and-pushing) · [Resources](#resources)

## Installation

Lenz is available in Zapier's App Directory (Beta): <https://zapier.com/apps/lenz/integrations>. Draft versions pushed with `zapier push` are visible only to the developer account that uploaded them and anyone invited via a share link.

## Actions

New Zaps build on three actions, matching the Lenz API (`POST /api/v1/review`, `/api/v1/extract`, and `/api/v1/check`):

| Action | Maps to | Returns |
|---|---|---|
| **Review a Draft** | `POST /api/v1/review`, `/api/v1/review/file` | Whole-document review across all six verifiers (`fact`, `citation`, `math`, `visual`, `logic`, `reference`). Returns `clean`, `outcome`, `findings[]` (with optional span replacements in `suggested_edits`), `unchecked[]` for items beyond `Max Checks`, `pending_verifiers`, and `credits_charged` (**Checks Charged**). Runs via Zapier's signed callback. |
| **Extract Claims** | `POST /api/v1/extract`, `/api/v1/extract/file` | Atomic, self-contained verifiable factual statements extracted from text, a URL, or a file without checking them: `status`, `statement` (**Primary Statement**), `statements[]`, and `language`. Useful before fanning out to **Check Statements** with custom filters or per-statement context. |
| **Check Statements** | `POST /api/v1/check` | Runs one verifier (`fact` or `citation`) on 1 to 20 statements or statement–source pairs. Returns `clean`, `outcome`, `findings[]`, `finding_count`, `issue_count`, and `credits_charged` (**Checks Charged**). Runs via Zapier's signed callback. |

Around them:

| Operation | Type | Maps to | Returns |
|---|---|---|---|
| **New Review Completed** | Trigger | `GET /api/v1/reviews?status=completed` | One item per completed review started from Zapier, n8n or the API, newest first: `review_id`, `result`, `clean`, and the counts from `stats`. No findings: add **Find Review** for those. |
| **Find Review** | Search | `GET /api/v1/reviews/{id}` | The same output as **Review a Draft**, for a review found by its Review ID. |
| **Find Check** | Search | `GET /api/v1/checks/{id}` | The same output as **Check Statements**, for a check found by its Check ID. |
| **Continue Review** | Action | `POST /api/v1/reviews/{review_id}/continue` | The updated review, in the same output as **Review a Draft**, after running items the review left unchecked. |
| **Export Review** | Action | `GET /api/v1/reviews/{id}/export` | The completed review as a Zapier **File**: `docx` (the draft with the findings marked) or `pdf` (the sign-off report), plus `filename`, `content_type`, `format`, and, for Word, `source` (`original` or `rebuilt`). |

### Review a Draft

**Review a Draft** checks an entire document in one step and groups what it checked into `findings[]` (`Document -> Statements -> Verifiers -> Findings -> Issues -> Suggestions`):

- **Draft (`text`) or File (`file`)** — provide one, never both:
  - **Draft**: plain text up to **150,000 characters** (longer text is truncated and `input_truncated` is `true`), or one public `http(s)` URL to a web page, Google Doc, PDF (`.pdf`), YouTube video, image (`.png`, `.jpg`, `.jpeg`, `.webp`), or audio recording (`.mp3`, `.m4a`, `.wav`, `.ogg`, `.webm`), read up to **50,000 characters**. Pages behind a login cannot be fetched.
  - **File**: `.docx`, `.pdf` up to **300 pages**, `.html`, `.md`, `.txt`, `.png`, `.jpg`, `.webp`, `.mp3`, `.m4a`, `.wav`, `.ogg`, or `.webm` up to **10 MB**, passed from an earlier step or as a public HTTPS URL.
  - **Start Page (PDF)** / **End Page (PDF)** (`start_page`, `end_page`): optional 1-indexed inclusive page bounds (`1` to `300`) for PDF file uploads. Lenz reads the document's opening context and trailing bibliography alongside the selected page range.
- **Six verifiers in one pass**:
  - `fact` — adaptive multi-model fact verification against primary and authoritative sources. When a statement runs through the full four-stage pipeline (`Framing → Research → Panel Review → Conclusion`, where multiple models from different vendors research external sources and three independent reviewers score source quality, evidence fit, and claim precision), the finding includes `url` (`https://lenz.io/workbench/<id>`) linking to the full trace in the Workbench.
  - `citation` — checks inline links, bare URLs, DOIs, statutes, and case citations against the cited source.
  - `math` — checks table totals, percentages, rates, and cross-section arithmetic against the draft itself.
  - `visual` — checks figures, charts, and tables in `.pdf` and `.docx` uploads against the surrounding prose.
  - `logic` — checks closed-book internal logical consistency across the document.
  - `reference` — checks internal cross-references across the document for missing or misdirected sections, clauses, schedules, tables, and figures.
- **Max Checks (`max_checks`)**: unified check budget, `1` or more, across every verifier. Blank sends `30` (the API itself checks everything when `max_checks` is omitted; this app always sends a budget so a long draft never costs more than expected). Enter a higher number to check more. `0` is rejected: to extract factual statements without checking them, use **Extract Claims**. Extracted statements and citations past this budget are returned in **Unchecked Items** (`unchecked[]`: `{item_id, verifier, index, statement, citation}`), ready for a follow-up **Continue Review** step.
- **Suggest Edits (`suggest_edits`)**: when `true`, findings with a suggested rewrite also include minimal character-offset replacements (`findings[].suggested_edits`: `{start, end, text, replacement}`) in the response language at no extra check cost.

### Continue Review

**Continue Review** runs items that a completed or cancelled review left unchecked, and returns the updated review in the same shape as **Review a Draft** and **Find Review**:

- **Review ID (`review_id`)**: the review's ID or Workbench link. The continuation inherits the original review's `visibility`, `language`, `supplied_sources`, and `exclude_sources`.
- **Item IDs (`item_ids`) or Verifiers (`verifiers`)**, never both: up to 200 `item_id` values from `unchecked[]` or from failed `findings[]` that were not charged, or a subset of the six verifiers. Leave both blank to run everything left in `unchecked[]` and resume discovery for any verifier in `pending_verifiers`.
- **Max Checks (`max_checks`)**: the most checks this continuation may run, `1` or more. Blank runs all eligible items.
- When nothing eligible remains, the step returns the review immediately and costs **0 checks**. A continuation that outlasts the step is picked up again every 45 seconds until it completes.

### Extract Claims

**Extract Claims** pulls verifiable factual statements out of **Text** (up to 50,000 characters, or one public web page, Google Doc, PDF, YouTube video, image, or audio URL) or **File** (`.docx`, `.pdf` up to 300 pages with optional **Start Page** / **End Page**, `.html`, `.md`, `.txt`, image, or audio up to 10 MB). It does not check them. To check a whole document across all six verifiers, use **Review a Draft**.

- **Focus (`focus`)**: optional hint up to 300 characters (for example, `pricing and headcount`), at no extra check cost. It selects only from statements Lenz already extracted; it never invents or rewrites statements. When nothing matches, `status` is `no_match` with an empty `statements[]` list rather than falling back to unfocused statements.
- **Locate (`locate`)**: when `true`, keeps only the statements Lenz can trace back to the input and returns where each is made in **Locations** (`locations[]`: `{statement, positions[]}`, each position `{start, end, text}`; on a file `start`/`end` are `null` and `text` is the matched passage). A statement found nowhere in the input, or with a different figure, is dropped; if that leaves none, `status` is `not_a_claim` and `message` says Locate may be why. If Lenz cannot locate the statements, all of them are returned, `locations` is empty and `message` says so. Off by default; adds a few seconds.
- A Zap step has a ~30-second execution ceiling and fetching a slow external URL can approach it; for long web pages, pass the page text directly when you already have it.

### Check Statements

**Check Statements** runs a single verifier (`fact` or `citation`) on a single **Statement** (`text`) or up to 20 line items in **Items** (`items[]`). It is stateless: to check the remaining items on a review, use **Continue Review**.

- **Verifier (`verifier`)**: `fact` (default) or `citation`. For `math` or `logic`, use **Review a Draft** with **Verifiers** set to `math` or `logic`. Fact checking is unified and adaptive — there is no `depth` parameter, and full four-stage investigations run automatically when needed at no extra check cost.
- **Shared Context (`shared_context`) and per-item Context (`items[].context`)**: entity or scope disambiguation up to 1,000 characters for `fact` (used to frame the statement, never treated as evidence). Ignored on `citation`.
- **Exclude Sources (`exclude_sources`)**: up to 20 HTTP(S) URLs, DOIs, or bare domains (`example.com`) excluded from web evidence when `verifier` is `fact` — useful when checking your own published page so Lenz does not cite the draft back to itself.
- **Citation item fields**: when `verifier` is `citation`, each item accepts `statement` plus `url`, `doi`, `cite`, `item_source_text`, and `item_published_date` (`YYYY-MM-DD`).

### New Review Completed, Find Review, Find Check

- **New Review Completed** polls `GET /api/v1/reviews` (the 100 newest completed per poll) and fires once per review, deduped on `review_id`. A review still running is skipped until it completes: Zapier never re-sends an id it has seen. The scope is the account's API reviews, whichever key or integration started them; reviews run in the Workbench are not listed.
- **Find Review** and **Find Check** return one item, shaped exactly as **Review a Draft** and **Check Statements** shape theirs, so a step mapped from one maps from the other. An unknown (`404`) or expired (`410`) ID returns no item, so Zapier's own "found / not found" handling runs. A job still running is returned as it stands, with `status` saying so.

### Export Review

**Export Review** downloads a completed review and returns it as a Zapier **File** for a following Gmail, Outlook, Slack, Google Drive or Dropbox step. **Format** is `docx` (default: the draft with findings and suggested edits marked in it) or `pdf` (the sign-off report). A review of a URL can only be exported as `pdf`. A review that is still running is tried again after a minute. When Lenz refuses for good (`409`: did not complete, a URL review as `docx`, or nothing to mark), or the Review ID is unknown or expired (`404`/`410`), the step halts with the reason rather than counting as an error.

## Checks and pricing

Every account draws from one pool of **checks** (`1 action = 1 check`):

- **Fact check** (`Review a Draft` and `Continue Review` fact findings, and `Check Statements` with `fact`): **1 check** per statement checked. Full four-stage escalations inside `/review` and `/check` are prepaid (**0 extra checks**).
- **Citation check** (`Review a Draft` and `Continue Review` citation findings, and `Check Statements` with `citation`): **1 check** per checked citation. Sources Lenz could not fetch or read and cached judgments are refunded (**0 checks**).
- **Internal verifiers (`math`, `visual`, `logic`, `reference`)**: inside **Review a Draft** and **Continue Review**, **0 checks** when clean — clean checks pass silently without emitting a finding — and **1 check** only when an issue is surfaced.
- **Continue Review**: charges only for what the continuation newly checks, at the rates above; **0 checks** when nothing eligible remains.
- **Extract Claims**: **1 check** per uncached call that returns at least one statement; **0 checks** when no checkable statements are found or on a cache hit (bounded by a 1,000 calls/day limit). Extraction inside **Review a Draft** carries no separate extraction charge.
- **Per-account verdict cache**: **0 checks** (cache hits return near-instantly). Fact-check verdicts are cached strictly per account — never shared across customers — for **24 hours** by default, and **1 hour** for time-sensitive statements.

For backwards compatibility with existing Zaps, the wire key for the step's cost remains `credits_charged` (labelled **Checks Charged** in the Zap editor).

## Findings and filter values

**Review a Draft** and **Check Statements** emit the same `findings[]` item shape. **Continue Review** and **Find Review** return the same output as **Review a Draft**, so its rows below apply to them too. Every declared output field is present on every result — empty (`""`, `[]`, `0`, or `false`) rather than omitted when it does not apply — because Zapier's **Filter** treats "does not exist" and "is empty" as different conditions.

| Field | Where | Values |
|---|---|---|
| `status` | Review a Draft, Check Statements | `completed` or `failed` once terminal (`cancelled` jobs map to `failed` with `failure_class: "cancelled"`). If Zapier resumes a step early — for example when a warranted check inside a review emits a `certificate.timestamped` webhook before the review finishes — `status` reflects the in-progress state (`queued`, `assessing`, `verifying`, or `running`) and `message` gives the ID so you can read it later. Filter on `status` = `completed` before acting on results. |
| `result` | Review a Draft, Check Statements | `incomplete` (a check failed), `issues_found` (at least one finding has `triage` `fix`), `needs_review` (none to fix, at least one to `review`), `clean`, or `unchecked`, in that order of precedence. Empty until the run ends. |
| `outcome` | Review a Draft, Check Statements | Kept for existing Zaps: `result`, with `needs_review` reported as `issues_found`. New Zaps should use `result`. |
| `clean` | Review a Draft, Check Statements | `true` when `result` is `clean`; `false` otherwise. Note: on **Review a Draft**, if `citations_skipped` is non-empty (`url_input`, `switched_off`, or `insufficient_credits`), `clean` covers only the checks that ran. |
| `findings[].verifier` | Review a Draft, Check Statements | `fact` or `citation`; on Review a Draft also `math`, `visual` (PDF/DOCX uploads), `logic`, or `reference`. |
| `findings[].item_id` (**Item ID**) | Review a Draft | The item's ID within the review (`itm_...`). Pass the ID of a failed finding that was not charged to **Continue Review** to run it again. |
| `findings[].review_index` (**Review Index**) | Review a Draft, Check Statements | Kept for existing Zaps: 0-based index within the review for this verifier. New Zaps should use `item_id` with **Continue Review**. Empty (`null`) on standalone checks or on `visual`/`reference` findings. |
| `findings[].verdict` | Accuracy verifiers (`fact`, `math`, `visual`, `logic`, `reference`) | `Accurate`, `Mostly accurate`, `Mixed`, `Mostly inaccurate`, `Inaccurate`, or `No Public Record`. `No Public Record` means no public record in the evidence settles the statement — it is an answer, not a failure and not `Inaccurate`. |
| `findings[].verdict` | Citation verifier (`citation`) | `Supported`, `Partly supported`, `Contradicted`, `Unsupported`, or `Not checked`. |
| `findings[].triage` | Review a Draft, Check Statements | What to do with the finding, from its verdict and confidence together: `fix` (an issue: `Inaccurate` or `Mostly inaccurate` at high or medium confidence, or a citation that is `Contradicted` or `Unsupported`), `review` (needs a closer look: `Mixed`, `No Public Record`, any low-confidence verdict, `Partly supported`), `ok`, or `not_checked`. Branch on `triage` rather than enumerating verdict strings. |
| `findings[].is_issue` | Review a Draft, Check Statements | Kept for existing Zaps: `true` when `triage` is `fix` or `review`. |
| `findings[].citation_reason` (**Citation Reason**) | Review a Draft, Check Statements | Why a citation is `Unsupported` (`doi_not_found`, `page_not_found`, `quote_not_in_source`, `not_in_source`, `metadata_mismatch`) or `Not checked` (for example `login_required`, `blocked`, `no_text`). Empty otherwise. |
| `findings[].passed` | Review a Draft, Check Statements | `true` for `Accurate`, `Mostly accurate`, and `Supported`; `false` for issues; empty when `verdict` is `No Public Record`, `Not checked`, or the check failed. |
| `findings[].confidence` | Review a Draft, Check Statements | `high`, `medium`, or `low` on accuracy verifiers (reflecting reviewer agreement and certainty, distinct from the 1–10 score shown on full Workbench reports); empty on `citation`. |
| `findings[].rationale` | Review a Draft, Check Statements | Concise explanation of the finding, leading with the specific fact, figure, date, or source comparison. |
| `findings[].suggested_rewrite` | Review a Draft, Check Statements | Standalone corrected statement supported by the check, for your team to review before using (not verified itself). Empty when accurate or when no single correction is established. |
| `findings[].suggested_edits` | Review a Draft (`Suggest Edits` on) | Minimal character-offset span replacements (`[{start, end, text, replacement}]`) in the draft as sent. Empty (`[]`) otherwise. |
| `findings[].searched_pages` (**Sources**) | Review a Draft, Check Statements | `[{title, url}]` — the external sources examined for a `fact` finding. Empty (`[]`) when none apply. |
| `findings[].url` (**Lenz Page**) | Review a Draft, Check Statements | `https://lenz.io/workbench/<id>` when a full report was generated. Readable by the owning account when `Visibility` is `private`, or by anyone with the link when `unlisted` (never listed publicly or indexed). |
| `findings[].coverage_*` | Review a Draft, Check Statements (`fact` findings, owner only) | Warranty fields mapped from `fact.coverage` (see [Warranty fields (`fact.coverage`)](#warranty-fields-factcoverage) below). |
| `unchecked[]` (**Unchecked Items**) | Review a Draft | Overflow statements and citations beyond `Max Checks`: `[{item_id, verifier, index, statement, citation}]`. Run them with **Continue Review**. |
| `pending_verifiers` (**Pending Verifiers**) | Review a Draft | Verifiers whose discovery **Continue Review** can resume. |
| `continuation_*` | Review a Draft | The review's continuation: `continuation_run_id`, `continuation_status`, `continuation_total`, `continuation_completed`, `continuation_failed`, `continuation_remaining`, `continuation_credits_charged` (**Continuation Checks Charged**), `continuation_error`, and `continuation_failure_reason`. |
| `status` | Extract Claims | `ready` when statements were extracted, `not_a_claim` when none were, or `no_match` when a **Focus** excluded all extracted statements. |
| `statements[]`, `statement` | Extract Claims | `statements[]` holds every extracted item (`[{statement}]`); `statement` (**Primary Statement**) holds the single most check-worthy statement. (`claim` is kept alongside `statement` for existing Zaps.) |

**Review a Draft** also continues to populate legacy `issues[]` and `citation_issues[]` alongside `findings[]` so Zaps built on 2.x keep working unchanged. New Zaps should map `findings[]` and `unchecked[]`.

### Warranty fields (`fact.coverage`)

On qualifying Pro and Scale accounts with Covered Verification enabled, completed `fact` findings returned to the owning account include warranty metadata from `fact.coverage`:

- `coverage_status` (**Warranty Status**): `covered` when a warranty certificate was issued for `(account, analysis)`, `uncovered` when evaluated and not warranted, or `""` when Covered Verification does not apply (for example on `citation`, `math`, `visual`, `logic`, or `reference` findings, or non-owner reads).
- `coverage_reasons` (**No Warranty Because**): comma-separated reason codes (`plan`, `account`, `verdict`, `quality`, `withdrawn`, `issue_failed`) when `coverage_status` is `uncovered`; `""` otherwise.
- `coverage_certificate_id` (**Certificate ID**) and `coverage_certificate_url` (**Certificate URL**): identifier and link for the cryptographically signed, timestamped record — proof of what Lenz warranted and when, which you can check offline.
- `coverage_as_of` (**Warranted As Of**), `coverage_currency` (**Warranty Currency**), `coverage_cap` (**Warranty Cap**), and `coverage_aggregate` (**Warranty Aggregate Cap**): the analysis timestamp and per-claim / aggregate caps in major currency units.

The warranty applies when you publish the checked work or send it to a client, a court or regulator later contradicts Lenz's `Accurate` or `Inaccurate` verdict, and damages are awarded against you on that basis (fines, penalties, and settlements excluded; checks using `Supplied Sources` or zero data retention are ineligible). Full eligibility rules and current caps are at [lenz.io/warranty](https://lenz.io/warranty).

## Supplied sources, context, and exclusions

- **Supplied Sources (`supplied_sources`)**: supported on **Review a Draft** and **Check Statements**. Pass up to 50 reference documents (up to 500,000 characters total) — each item requires **Source Text** (`source_text`) and accepts optional **Source URL**, **Source DOI**, **Source Citation**, **Source Title**, and **Source Published Date** (`YYYY-MM-DD`). Items with blank **Source Text** are skipped. Lenz checks statements and citations against your reference documents alongside external sources. Checks that use supplied sources bypass the verdict cache, run as `private`, and are not eligible for warranty certificates.
- **Shared Context and Item Context** (**Check Statements**, `fact` verifier): disambiguates entities or timeframes (up to 1,000 characters). Context clarifies what the statement asserts; it is never treated as proof that the statement is accurate.
- **Exclude Sources** (**Check Statements**, `fact` verifier): up to 20 URLs, DOIs, or bare domains excluded from search retrieval so self-referential pages or known mirrors cannot corroborate the statement being checked.

## Languages

**Review a Draft**, **Extract Claims**, and **Check Statements** offer an optional **Language** dropdown with the **39 output languages** the Lenz API supports (**Continue Review** keeps the original review's language):

`en` `es` `de` `fr` `it` `pt` `nl` `sv` `da` `no` `fi` `bg` `sr` `ko` `pl` `ru` `uk` `hi` `ar` `ro` `el` `hu` `cs` `sk` `sl` `mk` `hr` `tr` `sq` `lt` `lv` `et` `be` `ca` `eu` `is` `ga` `cy` `mt`

- **Sets the response language, not the input language.** Leaving **Language** blank defaults to English (`en`), regardless of the language your draft is written in. Serbian (`sr`) responses are always written in the Latin script.
- **`auto` mode**: enter `auto` as a custom value on **Review a Draft**, **Extract Claims**, or **Check Statements** to receive findings or extracted statements in the language of the submitted text (falling back to `en` when the text is too short to classify).

## Credentials

Connect Zapier by signing in to Lenz via OAuth 2.0 (with PKCE):

1. Add a Lenz step in Zapier and choose **Connect a new account**.
2. Sign in to Lenz and approve access.
3. Zapier verifies the connection against `GET /api/v1/me/usage` and stores the connection's **webhook signing secret** (`GET /api/v1/me/webhook-secret`).

**Check Statements** and **Review a Draft** verify signed Lenz callbacks using that webhook secret so an access token that expires while a multi-minute job runs never loses the result; if a callback signature cannot be verified or the payload was omitted for size, the step falls back to reading the completed check or review by ID. Access tokens last one hour and refresh automatically. You can revoke a connection at any time from your Lenz account settings.

## Error handling and replays

Zapier disables a Zap after repeated hard errors, so transient conditions and balance limits are mapped to halt or replay instead of counting against the Zap's error budget:

| Condition | What Zapier does | Counts as an error? |
|---|---|---|
| Out of checks (`402`) | Halts the run, quoting the call's check cost, remaining checks, reset time, and upgrade link | No |
| Balance runs out mid-job (`insufficient_credits`) | Halts on Check Citations; skips remaining citations with `citations_skipped: "insufficient_credits"` on Review a Draft | No |
| Daily `/extract` limit (`429`) or in-flight limit | Waits the stated `Retry-After` and replays | No |
| Lenz at capacity or upstream providers unavailable (`503`) | Waits the stated `Retry-After` and replays | No |
| Network drop or untyped `5xx` | Waits 60s and replays | No |
| Continuation still running (Continue Review) | Waits 45s and replays until it completes | No |
| Review already running (`409 review_running`, Continue Review) | Waits 60s and replays | No |
| Review or item cannot be continued (`409 review_not_continuable`, `item_not_continuable`, `zero_retention_mismatch`), or the review is unknown or expired (`404` / `410`) | Halts with the reason | No |
| Missing webhook secret on the connection | Halts with instructions to reconnect your Lenz account | No |
| Focus over 300 characters, or both/neither Text and File | Halts with instructions | No |
| Expired access token (`401`) | Refreshes OAuth token automatically and retries | No |
| Revoked grant (`invalid_grant`) | Prompts you to reconnect | No |
| Unreadable input / invalid parameter (`422` / typed `502`) or forbidden resource (`403`) | Fails the run (replaying the same input would fail the same way) | Yes |

**Single attempt and replay safety.** Each step makes one HTTP attempt within a 28-second budget (inside Zapier's ~30-second ceiling) so `Retry-After` waits are handled by Zapier's scheduler rather than sleeping inside the worker. **Review a Draft** and **Check Statements** derive a deterministic `Idempotency-Key` from the run's callback URL and inputs: if Zapier replays a timed-out submission, Lenz returns the job already started rather than charging twice, while a new Zap run of the same text gets a fresh callback URL and runs independently. **Continue Review** polls for its result within the same 28-second budget instead of waiting for a callback, and its `Idempotency-Key` stays the same across replays.

Every error ends with `(Lenz request <id>)` — include that ID when contacting support.

## Example Zaps

### 1. Gate a draft before publishing or sign-off

```
[CMS / Google Drive trigger] ──▶ [Lenz: Review a Draft] ──▶ [Paths by Zapier]
  new draft or .docx/.pdf          Max Checks: 30              ├─ clean is true ──▶ publish
                                   Suggest Edits: true         └─ otherwise ─▶ post findings + Workbench link to Slack
```

1. Trigger when a draft enters review (for example, a new Google Doc, `.docx`/`.pdf` in Drive, or CMS webhook).
2. Add **Lenz: Review a Draft**, mapping **Draft** or **File**, with **Max Checks** left blank (`30`) and **Suggest Edits** set to `true`. During setup, clicking **Test** checks your connection's webhook secret and returns realistic sample findings without spending checks.
3. Add **Filter** or **Paths by Zapier**: continue to publish when `clean` **is true**, or route flagged runs (`issue_count` greater than `0`) to Slack, Linear, or email so your reviewers see each flagged statement, its `verdict`, `rationale`, `suggested_rewrite`, and `url` (`https://lenz.io/workbench/<id>`).

### 2. Extract statements with a Focus, then check them with context

```
[Webhook / Document] ──▶ [Lenz: Extract Claims] ──▶ [Looping by Zapier] ──▶ [Lenz: Check Statements]
                           Focus: "financials"        statements[]            Verifier: fact
                                                                              Exclude Sources: yourdomain.com
```

Use **Extract Claims** + **Check Statements** when you want to narrow extraction with a **Focus**, or attach `exclude_sources` or `shared_context`. To run the `unchecked[]` items from **Review a Draft**, pass its `review_id` to **Continue Review** instead.

## Legacy actions

Four earlier operations remain registered with `hidden: true` so existing Zaps continue running without changes:

- **Verify a Claim** (`POST /api/v1/check`, `verifier: "fact"`) — single-claim verification returning legacy verdict labels (`True`, `Mostly True`, `Mixed`, `Mostly False`, `False`, `No Public Record`). New Zaps should use **Check Statements** (`Verifier: fact`).
- **Assess (Fast)** (`POST /api/v1/check`, `verifier: "fact"`) — legacy fast single-claim check returning legacy verdict labels (`True`..`False`). New Zaps should use **Check Statements** or **Review a Draft**.
- **Check Citations** (`POST /api/v1/check` with `verifier: "citation"` for pairs, `POST /api/v1/review` with `verifiers: ["citation"]` for drafts) — standalone citation check. New Zaps should use **Review a Draft** or **Check Statements** (`Verifier: citation`).
- **New Verification Completed** (`GET /api/v1/checks` polling trigger) — polls account-wide completed checks.

## Building and pushing

**Push a version only from a commit whose CI run is green.** `npm test` runs the full Jest suite (with coverage thresholds) and `zapier-platform validate --without-style`, matching `.github/workflows/ci.yml`.

**Version numbers are set at release time, not per pull request.** Setting the version once when cutting a release avoids merge conflicts across open PRs; update `package.json` and the top heading of `CHANGELOG.md` together. Note that Zapier requires the previous minor series to exist before accepting a new minor version (patch numbers may skip).

**Announcing a promoted version.** After running `zapier promote`, announce the release via the release webhook URL (`KEY_SYSTEM_EVENTS_WEBHOOK_URL`), entered without writing it to shell history or disk:

```bash
read -rs KEY_SYSTEM_EVENTS_WEBHOOK_URL; export KEY_SYSTEM_EVENTS_WEBHOOK_URL
bash scripts/announce-release.sh 3.0.0
```

`scripts/announce-release.sh` checks that the version matches `package.json`, validates the webhook format, and passes the URL to `curl` on `stdin` (`ANNOUNCE_DRY_RUN=1` prints the payload without sending).

**Build and push from Linux or macOS, never Windows.** On Windows, `zapier-platform-cli` 19.1.0 embeds `AppData/Local/Temp/zapier-<hash>/` paths and a symlinked root `index.js` into `build.zip`. From Docker on Linux/Windows:

```bash
MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd):/src:ro" -v "$HOME/.zapierrc:/root/.zapierrc:ro" node:22-slim sh -c '
    mkdir -p /work &&
    tar -C /src --exclude=node_modules --exclude=build --exclude=.git -cf - . | tar -C /work -xf - &&
    cd /work && npm ci --omit=dev && npx --yes "zapier-platform-cli@^19" push'
```

Verify the archive layout before promoting:

```bash
unzip -l build/build.zip | head
# expect: index.js, definition.json, creates/, triggers/, node_modules/ (no AppData/ prefix)
```

## Resources

- [Lenz developer documentation](https://lenz.io/developers)
- [Warranty terms](https://lenz.io/warranty)
- [lenz-io Node SDK](https://github.com/lenzhq/lenz-io-node)
- [n8n-nodes-lenz](https://github.com/lenzhq/n8n-nodes-lenz)
- [Version history (`CHANGELOG.md`)](CHANGELOG.md)

## Maintainer

[@David19782](https://github.com/David19782)
