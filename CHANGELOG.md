# Changelog

User-facing changes to the Lenz integration for Zapier. Build and release
mechanics live in [README.md](README.md#building-and-pushing).

## 6.0.0 (2026-12-30)

- Breaking: Upgraded to Lenz API version **`2027-02-01`** (`X-Lenz-API-Version: 2027-02-01` on every request).
- Breaking: Adopted the unified 5-verdict scale (`Supported`, `Partly supported`, `Partly contradicted`, `Contradicted`, `Insufficient evidence`, plus `Not checked`) across all six verifiers (`fact`, `citation`, `math`, `visual`, `logic`, `reference`) with 1-to-1 triage (`Supported` -> `ok`; `Partly supported` and `Insufficient evidence` -> `review`; `Partly contradicted` and `Contradicted` -> `fix`; `Not checked` -> `not_checked`). Citation failure reasons map as `quote_not_in_source` / `page_not_found` / `doi_not_found` -> `Contradicted`, `metadata_mismatch` -> `Partly contradicted`, and `not_in_source` -> `Insufficient evidence`. `passed` is `true` for `Supported`, `false` for `Partly supported`, `Partly contradicted`, `Contradicted`, and `Insufficient evidence`, and `null` for `Not checked` or failed checks.
- Breaking: Removed all remaining `2026-05-13` / `2026-10-11` compatibility shims and deprecated fields: `outcome` (use `result`, including on hidden **Check Citations**), `findings[].is_issue` (use `findings[].triage`, including per-citation `triage` on hidden **Check Citations**), `findings[].review_index` and `unchecked[].index` (use `item_id`), `suggestRewrite` / `suggest_rewrite` on **Check Statements** (use `suggest_edits`, sent for `fact` only), `dissent` on hidden **Assess (Fast)**, legacy `issues[]` / `citation_issues[]` / summary-derived compat outputs on **Review a Draft** (use `findings[]`, `unchecked[]`, `triage_*`, and `warnings[]`), and legacy `claim` / `identified_claims` / `presumed_intent` / `original_input` outputs on **Extract Claims** (use `statement` and `statements[]`). Hidden legacy operations (**Verify a Claim**, **Assess (Fast)**, and **New Verification Completed**) now emit unified `2027-02-01` verdicts directly.

## 5.0.0 (2026-12-25)

- Feature: **Continue Review** action. Runs the items a completed or cancelled review left unchecked and returns the updated review, in the same output as **Review a Draft**. Choose items by **Item IDs** or by **Verifiers**, or leave both blank to run everything that remains. Costs 0 checks when nothing eligible remains.
- Feature: **Review a Draft** and **Find Review** output **Item ID** on findings and unchecked items, **Pending Verifiers**, and the review's continuation status, counts and checks charged (`continuation_*`). **Review Index** is still sent for existing Zaps; new Zaps should use **Item ID** with **Continue Review**.
- Breaking: **Check Statements** runs **Fact** and **Citation** only. For math or logic, use **Review a Draft** with **Verifiers** set to `math` or `logic`.
- Breaking: **Check Statements** no longer has **Review ID** or **Review Index**. To check the remaining items on a review, use **Continue Review**.
- Breaking: **Max Checks** on **Review a Draft** must be 1 or more; 0 is rejected. To extract factual statements without checking them, use **Extract Claims**.
- Breaking: Leaving **Max Checks** blank on **Review a Draft** now checks all extracted statements and citations. Blank used to mean 30, so a Zap that leaves it blank can check, and cost, more than before on a long draft. To keep the old limit, enter 30.
- Docs: **Extract Claims** says that it extracts factual statements. To check a whole document across all six verifiers, use **Review a Draft**.
- Update: **Max Checks** on **Review a Draft** no longer stops at 100. A number above 100 used to be lowered to 100; it is now used as entered, so a Zap set above 100 can check, and cost, more than before.
- Feature: **Review a Draft** and **Extract Claims** accept `.html`, `.htm`, `.md`, `.markdown` and `.txt` files.
- Feature: findings carry **Citation Reason** (`citation_reason`): why a citation failed (for example `doi_not_found`, `quote_not_in_source`, `not_in_source`) or is `Not checked` (for example `login_required`).
- Docs: the README describes `triage` and `result` as Lenz computes them.
- Feature: **New Review Completed** trigger. Fires once for each completed review started from Zapier, n8n or the Lenz API, with its result and counts (triage counts, Completed Checks, Failed Checks, Unchecked, Sources Read, Checks Charged). Reviews run in the Workbench are not included. Add **Find Review** with its Review ID to get the findings.
- Feature: **Find Review** and **Find Check**, the app's first searches. They look up a review (by its ID or Workbench link) or a check (by its ID) and return the same output as **Review a Draft** or **Check Statements**. An unknown or expired ID gives no result, so the Zap's own found / not-found path runs.
- Feature: **Export Review** action. Returns a completed review as a file the next step can attach or save: a Word document with the findings marked in the draft, or a PDF sign-off report. A review of a URL can only be a PDF. **Source** says whether Lenz marked the uploaded file itself (`original`) or built the document from the text (`rebuilt`).
- Feature: **Locate** on **Extract Claims**. When on, keeps only the statements Lenz can trace back to the input and outputs where each is made (**Locations**). Off by default; a Zap that does not set it sends what it always has.
- Feature: **Reference** in the **Verifiers** list on **Review a Draft**: checks cross-references inside the document, such as a clause that points to a missing schedule (#120).
- Update: internal only. The app uses lenz-io 4.6.0 (was 3.6.0). Outputs are unchanged.

## 4.2.0 (2026-12-16)

### Features

- Add `context` and `exclude_sources` on Review a Draft and `context` on Extract Claims (#113).
- Migrate all operations to canonical `/api/v1/` endpoints, drop `assess` scope, and add Review `verifiers` filter (#114).
- Send canonical `suggest_edits` on `POST /api/v1/check` (#115).

## 4.1.1 (2026-12-10)

### Features

- Add optional `Finding.review_index` output field and sample (#110).

## 4.1.0

- Feature: Expose canonical `result`, `findings[].triage`, `stats` (`sources`, `domains`, triage counts), and `warnings` on **Review a Draft** and **Check Statements** outputs.
- Refactor: Canonical actions now send only canonical `/api/v1/` fields (`max_checks`, `suggest_edits`) with zero deprecated API usage.
- Copy: Align checks terminology and review output labels with Lenz glossary.

## 4.0.0

4.0.0 replaces the separate `maxVerifications`, `depth`, and `maxCitations` inputs on **Review a Draft** with a single unified **Max Checks** (`max_checks`) budget. Existing Zaps on 3.0.0 continue running unchanged.

- Feature: **Check Statements** (`POST /api/v1/check`) — new unified action that runs one verifier (`fact`, `citation`, `math`, or `logic`) on 1 to 20 statements or statement–source pairs, with optional **Shared Context**, per-item **Context**, **Exclude Sources**, **Supplied Sources**, and **Review ID** + **Review Index** to attach follow-up checks to an existing review.
- Feature: **Unified `findings[]` and `unchecked[]` on Review a Draft** — emits all five verifiers (`fact`, `citation`, `math`, `visual`, `logic`) in `findings[]` alongside warranty metadata (`coverage_*`), supports unified **Max Checks** (0–100, default 30), and exposes overflow statements and citations in **Unchecked Items** (`unchecked[]`). Legacy `issues[]` and `citation_issues[]` outputs remain populated for existing Zaps.
- Feature: **Unified `statements[]` on Extract Claims** — returns `statements[]` and `statement` (**Primary Statement**) while keeping legacy `claim` populated for existing Zaps.
- Update: **Legacy actions hidden** — Verify a Claim, Assess (Fast), Check Citations, and New Verification Completed remain registered (`hidden: true`) so existing Zaps continue running unchanged.
- Update: copy, labels, and README aligned with unified **checks** pricing (`1 surfaced finding = 1 check`).

## 3.0.0

3.0.0 removes an action and an output field, so a Zap that uses either needs a change; nothing else a Zap maps changes.

- Removed: the **Ask Follow-Up** action. The Lenz API retired the endpoint behind it, so on 2.4.0 the action already fails; a Zap with an Ask Follow-Up step needs that step deleted. Its OAuth scopes (`ask`, `ask:read`) are no longer requested.
- Removed: the **Domain** output on Verify a Claim (also on each item of its Claims Found list) and on Extract Claims, which the Lenz API retired. The undeclared `entities` / `key_entities` values on Extract Claims and New Verification Completed are gone too. A Zap that mapped Domain now gets nothing there.
- Feature: **Lenz Page (`url`) on Verify a Claim and New Verification Completed:** completed verifications now output `url` (`https://lenz.io/c/<slug>`, or empty when there is no page), matching Review a Draft's child verifications.
- Feature: **Audio file and URL support on Extract Claims and Review a Draft.** Both actions now support audio file uploads (`.mp3`, `.m4a`, `.wav`, `.ogg`, `.webm` up to 10 MiB) via **File**, as well as direct audio URLs via **Text** / **Draft**. Audio files are identified via MIME type or magic-byte sniffing, and audio `.webm` files recorded by browsers are normalized automatically.
- Feature: **Start Page and End Page on PDF uploads** in Extract Claims and Review a Draft. Both optional (1 to 300, inclusive, Start Page no later than End Page) and for a `.pdf` **File** only: Lenz checks the claims on those pages, reading the document's opening pages only for context. Left empty, the whole PDF is read as before. PDFs of up to 300 pages are now accepted (was 100).
- Update: the **Language** dropdown on every action offers the 39 output languages the Lenz API supports (was 13). `auto` and any other code can still be entered as a custom value.
- Docs: the README and field help describe Lenz as an accuracy verification API and use the current product positioning. Nothing the actions do changes.

## 2.4.0

- Feature: **Supplied Sources** on Verify a Claim, Check Citations and Review a Draft: sources you provide (Source Text, with an optional URL, DOI, citation, title and published date) that Lenz checks against beside the web. On Verify a Claim each source says where it came from in **Source Origin** (`web` or `supplied`).
- Fix: **a check stopped elsewhere now ends the step.** A verification, review or citation check stopped with lenz.io's Stop button read as "still running" since 2.3.0, which asks for the API version that names such a job `cancelled`. It now reads `failed`, with Failure Class `cancelled` and Retryable false, as it did before 2.3.0, so a Zap that filters on Status sees it end.
- Update: internal only. The app uses lenz-io 3.6 (was 2.18), the SDK release that sends Supplied Sources; 2.18 dropped them from every request. Outputs are unchanged, except that one error a step can stop with (a review whose result can no longer be read) is now named `LenzNotFoundError` instead of `LenzError`, with the same message. A required field left blank on a live run (an empty Claim) stops the step with "claim is required." instead of being sent; the step is not retried.
- Update: **Serbian** (`sr`) is now in the Language dropdown on every action. Lenz answers in Serbian in the Latin script, also when the text it checks is in Cyrillic. Nothing else changes.
- Update: internal only. The actions read only the Lenz API's 2026-10-11 response shape,
  the one 2.3.0 already asks for; the code that also read the earlier (2026-05-13) shape
  is gone. **No output changes**: for every recorded API response, every action and the
  trigger give the same fields, in the same order, with the same values as 2.3.0. Like
  2.3.0, it needs a Lenz API that serves 2026-10-11.
- Feature: **File upload support on Extract Claims and Review a Draft.** Both actions now accept either **Text** (draft/text string) or **File** (a document or image up to 10 MiB, passed from a previous step or as a public `https://` URL), supporting `.docx`, `.pdf`, `.png`, `.jpg`, and `.webp`. Providing both or neither is rejected before sending. Files are downloaded safely (bounded to 10 MiB, SSRF/private network protection) and submitted via multipart endpoints (`POST /api/v1/extract/file` and `POST /api/v1/review/file`). File refusal errors (`empty_file`, `file_too_large`, `unsupported_file_type`, etc.) halt the Zap gracefully on live runs and show a clear configuration error during editor testing.
- Docs: the Review a Draft Status row now says why a review can come back `queued`, `assessing` or `verifying` (Zapier resumes on the first message to its callback address, and a covered account's deep check can send a certificate message first) and how to read the finished review by its Review ID. Nothing the action does changes.
- Docs: Verify a Claim's `needs_input` reason is now documented as `multi_claim` only. The README still listed `duplicate_found`, which the Lenz API retired on 2026-09-26. Its fields (Duplicate Verification ID, Duplicate URL, Similar Claims) stay on every result, always empty. Nothing the action does changes.

## 2.3.1

- Fix: **Assess (Fast) no longer hides the claims it did not check.** A text with more claims than one call assesses (20) used to give 20 rows and nothing about the rest. The rest now come back in a new output, **Claims Not Checked** (`more_claims`), a list you can send on as their own steps. It is empty when there are none, and it is not the same as a row's **Other Claims Found**.
- Fix: **Passed is empty when there is no verdict.** On Assess (Fast), an `Error` row, and on Verify a Claim a result with no real verdict, gave `Passed: false`, so a Zap's "claim failed" branch fired for a claim that was never checked. They now give an empty Passed, as the README has always said, and so does a verdict label this app does not know (one the API adds later), which used to give `false` too. A Zap that branched on "Passed is false" for an Error row will stop matching it: send an empty Passed (or `Verdict` is `Error`) to its own path.
- Fix: **A failed Verify a Claim now says why on a live run.** Read from Lenz's signed callback it gave the code in Error and an empty Failure Reason. It now gives what happened in **Error** and the code in **Failure Reason**, as a read from the status route does. The code is the same on both; the sentence can be worded a little differently, because the status route gets its own from the API. A Zap that matched `Error` on a code such as `not_a_claim` should match **Failure Reason** instead; one that checked that Failure Reason is empty on a failure will no longer match.
- Fix: **Check Citations halts the Zap when the balance runs out after the check was accepted.** The API takes a check when the account can afford one citation, then counts the citations; if the balance is short it fails the check `insufficient_credits` ("This check needs 3 credits, one per citation it checks. Nothing was charged."). The step used to end normally with that failed check in its output, so the Zap carried on unless it filtered on Status. It now halts with that sentence and a link to add credits, as a balance of zero already did at submit. A Filter or Paths step that branched on Failure Reason `insufficient_credits` will no longer see that value, because the step halts instead of returning it. A halted run does not count toward the Zap's error rate and the step is not retried on its own: add credits and the Zap checks again on its next trigger (a paid plan can also replay the whole Zap from its history, which repeats the earlier steps). Review a Draft is unchanged (it skips its citations and says so).
- Fix: a sample shown while testing is now a fresh copy for each run, so nothing a run changes can show up in the next one.
- Docs: the Maximum Citations to Check help text now says that 0 or a negative number, like a blank field, checks up to 20.

## 2.3.0

- Update: **Test in the Zap editor now checks your claim for real on Assess (Fast).** It used to return a built-in example (the Eiffel Tower claim), which looked like a wrong answer for whatever you had mapped. A test now takes about 15 seconds and uses 1 credit per claim assessed, like a turned-on Zap. The same Zap sending the same text and language again within the same clock hour gets the stored answer back at no charge, whether that was a test or a live run; a new hour is a new check. With no text mapped yet, Test still shows the example. A long text with many claims can take longer than the 30 seconds Zapier gives a test step; Test then shows the example, marked `SAMPLE, not a result for your claim`, with a Message saying the test got no result in time, instead of an error. The check may still finish and use credits; clicking Test again within the hour returns its stored answer, while a different text is a new check. A live run is unchanged. No output field changes.
- Update: Verify a Claim's Test still shows an example, because a real check takes about 90 seconds and 10 credits, longer than the 30 seconds Zapier gives a step. The example's **Claim** now starts with `SAMPLE, not a result for your claim`, so it cannot be read as a verdict on your text. Review a Draft, Check Citations, Ask Follow-Up and Extract Claims are unchanged.
- Update: when Lenz finds no public record of a claim, Verify a Claim gives the verdict `No Public Record`, an empty **Lenz Score**, and an empty **Passed** (not `false`): no public record would show this. Assess (Fast) reads such a row the same way. A Review a Draft that has such a claim lists it under Issues with that verdict, and its Outcome is `issues_found`. Send an empty Passed to its own path rather than the "failed" one. On the 2026-10-11 response version a failed verification's **Failure Reason** is one of `not_a_claim` (nothing to check), `upstream_unavailable`, `internal` or `cancelled`, where it used to name the pipeline step that stopped; **Failure Class** and **Retryable** are unchanged.
- Update: the app now asks the Lenz API for its 2026-10-11 response version, on every
  request it makes. Signed callbacks for Verify a Claim, Review a Draft and Check
  Citations arrive in that version too. **No output changes** apart from the added
  output in the next entry: every action and the trigger give the same fields, with
  the same values, as before. A failed assessment
  row still reads `Error` with confidence `low`, a check that found nothing to verify
  still reads `no_claim` / `not_a_claim`, Extract Claims still gives Primary Claim and
  Identified Claims, and New Verification Completed still gives `modified_at`.
  Three things read differently, all from the API itself: the sentence in Verify a
  Claim's Error field on a failure read from the status route is the API's current
  wording; an extraction that lists a claim now always has status `ready`; and on
  Review a Draft, a review of a draft kept under zero retention that found nothing
  checkable gives the standard hint in Error, where it gave `no_claim`.
- Update: failures are named by what they are. On Assess (Fast), **Error Code** on a row that
  could not be checked reads `upstream_unavailable` (a provider, or the time budget; where it
  read `timeout`) or `internal` (where it read `framing_failed`), and `no_claim` as before.
  Assess (Fast) now replays a step whose rows all failed in a way that can succeed later, as
  Lenz marks it, rather than by a fixed list of codes; the others stay as rows. On Review a
  Draft and Check Citations, **Failure Reason** reads the same codes, and **Error** is Lenz's
  hint, or the code when there is none (a review that could assess no claim says to retry it,
  where it opened with a sentence about the cause). Branch on **Failure Class** and
  **Retryable**, not on the cause. Extract Claims on a link whose page could not be read now
  stops with a message saying so and to paste the page's text instead.
- Update: Assess (Fast) can give the verdict `No Public Record` for a claim with no public
  record, with a Confidence of `low` or `medium` (never `high`) and an empty **Passed**,
  like Verify a Claim. Review a Draft lists such a claim under Issues.
- Update: new output **Pages the Reviewers Looked At** (`searched_pages`) on each Assess
  (Fast) claim and on each issue of Review a Draft: a list of pages, each with a Title and
  a URL, in the order Lenz sends them. They are pages to look at, not checked sources that
  confirm the verdict. A page is listed only when its title is text and its link is an
  `http://` or `https://` address with no embedded sign-in and no space or control
  character; the list is empty when there
  are none, on an `Error` row, and until the Lenz API sends the field. On Review a Draft an
  issue shows the pages of the claim it is about. Nothing else changes in this entry.

## 2.2.0

- Update: Extract Claims accepts `auto` in the Language field: the claims are written in
  the language of the text (of the fetched page when Text is a URL), and a text too short
  to tell comes back in English. Enter it as a custom value; a code you pick always wins.
  Extract Claims also has a new **Language** output, the code the claims are written in.
  Check Citations still does not accept `auto`. Takes effect once the Lenz API accepts
  `auto` on Extract.
- Update: Reviewer Dissent is deprecated: the Lenz API no longer returns it, so the field is always empty. It stays so existing Zaps keep working; a Zap that branches on it being non-empty will no longer take that branch.
- Update: the Language field's help text on Assess, Verify a Claim and Ask Follow-Up
  now mentions `auto`, which answers in the language of the text (on Ask Follow-Up, the
  language of the claim being discussed). Enter it as a custom value; the dropdown and
  what the actions send are unchanged. Do not release this version until the Lenz API
  accepts `auto`.
- Update: docs only. Review a Draft accepts `auto` in the Language field too (the review comes
  back in the language of the draft, one language for the whole review); the README now says so.
  Extract Claims and Check Citations still do not accept it. Nothing the action sends changes.
  Takes effect once the Lenz API accepts `auto` on Review a Draft.
- Update: the actions can now also read the newer response shape of the Lenz API
  (failure blocks, rows with a status instead of an `Error` verdict, an extraction as
  a list of claims, `completed_at`). This version still asks for the shape it always
  has, so nothing changes for existing Zaps: every output is exactly what it was.
  For the newer shape the actions do not fail and every output key is present, but the
  values are not promised to match what the current shape gives; that comes with a
  later version that asks for the newer shape.
- New create/assess and create/extract_claims: **Nothing Checkable**, a true/false
  field that is true when nothing in the text can be checked. Status keeps its values.

## 2.1.0

- New create/review_draft: **Review a Draft**, checks every factual claim in a draft,
  deep-checks the ones that look wrong or uncertain, and returns the problems with
  suggested fixes, in one step. Optionally checks the draft's citations too.
- New create/check_citations: **Check Citations**, checks that each source a draft
  links to says what the draft attributes to it.
- Both run like Verify a Claim: the step waits for Lenz's signed callback (two to four
  minutes for a review), Test returns an example without spending credits, and a
  replay of a run returns the job it already started instead of paying for a second.

## 2.0.0

**You now connect by signing in to Lenz instead of pasting an API key.** This is a new
major version because Zapier cannot move an existing connection to the new sign-in: Zaps
built on 1.x keep working on their API key until you reconnect them. To switch, open each
Lenz step, choose *Connect a new account*, and sign in.

- New: connect with your Lenz sign-in (OAuth 2.0 with PKCE). Lenz asks you to approve
  access every time you connect.
- New: no webhook secret to set up for Verify a Claim. It is fetched automatically when
  you connect.
- Update: your sign-in refreshes itself when it expires, which it does every hour. You are
  only asked to reconnect if the connection has actually been revoked.
- Update create/verify_claim: the result is read from Lenz's signed callback, so a sign-in
  that expired while the check was running cannot lose it.
- Everything in 1.5.0 is here too: Suggested Rewrite on Verify a Claim and New
  Verification Completed, the Ask Follow-Up replay guard, and waiting instead of
  failing when a replay meets a still-running first attempt.

## 1.5.0

- New create/verify_claim and trigger/new_verification: **Suggested Rewrite
  (not verified)**, a rewrite of the claim that the verification's findings
  support, for a person to review before using it. It has not been verified
  itself. Empty for a true claim, when no correction is established, and on
  older verifications.
- Fix create/ask: a run that waits and replays after a timeout is no longer
  charged twice, and no longer adds the question and a second answer to the
  stored conversation. The action sends an idempotency key built from the
  Zap, the question and a ten-minute window. The edge: the same Zap asking
  the same question of the same verification twice within ten minutes gets
  the first answer again.
- Fix create/assess and create/ask: a replay that arrives while Lenz is still
  working on the first attempt now waits and tries again, instead of failing
  the run.
- New create/assess: each claim carries **Error Code**, **Hint**, **Other
  Claims Found**, **Reviewer Rationale** and **Reviewer Dissent**. A claim
  that could not be checked comes back as a row whose Verdict is `Error`, with
  Error Code saying why (`no_claim`, `framing_failed`, `upstream_unavailable`
  or `timeout`) and Hint saying what to send instead, so a Filter or Paths
  step can branch on the reason rather than on a bare "Error". Error rows
  cost nothing. Other Claims Found lists the claims in a compound input that
  were not the one assessed, to fan out into their own steps.
- Fix create/assess: a run that waits and replays after a timeout no longer
  pays for a second panel. The action sends an idempotency key built from the
  Zap, the input and the current hour, so Lenz returns the answer it already
  produced. Where Zapier does not supply a Zap id, the key is the input and
  the hour alone; Lenz already scopes keys to your API key. The one edge: the same Zap sending the same text twice on purpose
  within one hour gets the first answer twice. Verify a Claim was already
  covered by its per-run callback URL; Extract Claims is free.
- Fix create/assess: when every claim comes back as an `Error` row for a
  reason that passes on its own — `upstream_unavailable` or `timeout` — the
  run waits and replays instead of returning `Passed: false`. Those rows
  cost nothing, and returning them would have sent a claim that was never
  checked down a Zap's "failed fact-check" branch. The wait runs to the top
  of the next hour rather than 60 seconds: the replay key below is tied to
  the hour, and a sooner replay would be handed the same stored rows back. A result that mixes
  verdicts with such rows is returned as is, because the verdicts were
  charged; each row's Error Code says which is which.
- Update create/assess: `Status` is `ok` or `no_claim`. `ambiguous` is gone —
  the API retired it on 2026-09-12 and now checks a vague claim on its most
  likely reading. **Candidate Claims** is still emitted and always empty.
- Update create/verify_claim: the `clarification_required` reason is gone for
  the same cause. **Candidate Readings** is still emitted and always empty. A
  Paths step with a branch on either retired value has a leg that never
  fires; remove it.
- Fix create/assess and create/extract_claims: both calls pin their own
  timeout to the Zap step budget. The updated Lenz SDK gives `assess` a 45s
  and `extract` a 90s wait by default — right for a script, but past the
  ~30s Zapier allows a step, so without the pin the step would be killed and
  counted as a failure instead of paused or mapped. Requires `lenz-io`
  ≥ 2.15.0.

## 1.4.0

Problems that pass on their own now pause your Zap instead of failing it.
Zapier turns a Zap off after enough failed runs, and conditions like a busy
moment at Lenz or a brief network drop were counting toward that.

- Update create/verify_claim, create/assess, create/extract_claims,
  create/ask and trigger/new_verification: a call makes one attempt and hands
  the waiting to Zapier, which replays the run. It used to retry up to four
  times inside a single run, sleeping a stated wait of as much as a minute —
  longer than Zapier allows a step to take, so the run was killed and counted
  as a failure before the wait it was told to honour had passed.
- Update create/verify_claim, create/assess, create/extract_claims,
  create/ask and trigger/new_verification: a network drop, or a temporary
  error from Lenz that names no reason, now waits and replays instead of
  failing. Errors that ARE about your input — a claim that could not be
  framed, text that could not be read — still fail the run, because replaying
  them would spend it again for the same answer.
- Note on replays: if a request timed out after Lenz had already received it,
  the replay can run that check a second time and charge for it. Being out of
  credits or hitting a cap is refused before any work, so those replays cost
  nothing; a timeout is the case we cannot tell apart from here.
- Fix create/verify_claim: a key with no webhook secret now halts the Zap with
  instructions instead of failing on every scheduled run. It cannot be fixed
  by retrying, so it was quietly using up the error budget that turns a Zap
  off.
- Update: connecting an account reports a rejected key as a reconnect prompt,
  and a network problem as a network problem, rather than showing the raw
  error text.
- Update: every error message ends with the Lenz request id, so support can
  trace one specific run.
- Fix create/verify_claim: when Lenz stops to ask for input, the action now says
  which of three things happened and hands over what Lenz found, instead of one
  fixed "rephrase and re-run" message for all of them.
- Fix trigger/new_verification: the trigger reads up to 100 finished checks per
  poll instead of 20, so a busy account stops losing the oldest ones.
- New create/verify_claim: **Depth**, to run a check at half the credit cost.
- New create/verify_claim: **Visibility**, to make a result readable by anyone
  holding its link.
- New create/extract_claims: **Focus**, to narrow the extraction to the claims
  you care about.
- Fix: **Language** is a dropdown of the twelve codes the API accepts, on all
  four actions. It was free text, and anything else failed every run.
- Fix create/verify_claim: the verdict fields are present-but-empty on every
  result, instead of missing on the ones that carry no verdict.
- Fix create/assess: the per-claim verdict fields are declared, so they can be
  mapped in the editor.
- New create/verify_claim: Sources carry the quote and the publication date,
  not just a title and a link; and the verdict carries Language, Domain,
  Warnings and Created At.
- New create/assess: each claim carries the Language its verdict is written in.

**Asking for input.** Lenz pauses a verification for three different reasons,
and each one needs a different response:

- **Several claims in one input** (`multi_claim`) — each is returned as a line
  item under Claims Found, so a Zap can fan them out into a check per claim.
- **One claim that reads several ways** (`clarification_required`) — the
  possible readings are returned under Candidate Readings; pick one and re-run
  with that wording.
- **This claim was already verified** (`duplicate_found`) — the existing
  result is returned under Similar Claims, with the first one's ID and URL
  lifted out as Duplicate Verification ID and Duplicate URL so they map
  straight into Ask Follow-Up.

That last one matters most. The old message told the user to rephrase and
re-run, which spends a full check to reproduce an answer that already exists.
Reusing it costs nothing.

All the new fields are present on every result and empty when they do not
apply, so a Filter or Paths step can rely on them. Nothing was renamed or
removed, and the request the action sends is unchanged.

**The trigger's page size.** Zapier polls every 1-15 minutes and only ever reads
the first page. At the old page size of 20, an account that finished more than
20 checks between two polls never saw the oldest of them — they had already
scrolled off the first page by the time the next poll ran. Nothing failed and
nothing was logged; the rows simply never reached the Zap. 100 is the largest
page the API will return, so a run of more than 100 between polls can still
outrun it.

**Three new fields, all optional.** Each is blank by default; a blank field is
left out of the request entirely, so a Zap built before this release sends
exactly what it sent before and gets exactly what it got before.

- **Depth** on Verify a Claim — Standard or Low. Low costs 5 credits instead of
  10. It runs at most 3 searches against a 12-page reading limit, where Standard
  keeps searching until it has enough and reads up to 48, and its debate stops
  after both sides' opening arguments rather than letting them answer each
  other. The panel still sees both cases in full. Every step runs the same
  models, and framing, the panel and the conclusion are identical at both
  depths.
- **Visibility** on Verify a Claim — Private or Unlisted. Private is the default
  and means only your account can read the result. Unlisted makes it readable by
  anyone holding its Verification ID or its lenz.io link, which is what you want
  when the Zap posts that link to people without Lenz accounts. Unlisted results
  are never listed in the public Library and never appear in search.
- **Focus** on Extract Claims — a hint of up to 300 characters, e.g. "pricing and
  headcount", that costs nothing extra. It only selects from the claims Lenz
  already found; it cannot add a claim, reword one, or change what counts as a
  claim. Over 300 characters the step stops with the actual count instead of
  being shortened without saying so, which would return a subset of the claims
  with nothing to indicate it happened. It is checked when you click Test, not
  only on a live run, and it pauses the Zap rather than failing it — the value
  is fixed in the step, so a failure there would count against the Zap on every
  run for something no retry can fix.

**Two things to know before branching on them.**

Verify a Claim now also returns **Depth** and **Visibility** as outputs, and the
Depth output is not always the Depth you asked for. You are charged for the depth
you REQUEST; the output echoes the depth the verdict was PRODUCED with. Lenz can
answer a Low request from a Standard verdict it already holds — that run costs 5
and reads back "standard". The two are meant to differ, so a Zap comparing them
will see mismatches that are not errors.

**The verdict fields are on every result now.** Verify a Claim promised
`Passed`, `Verdict`, `Confidence`, `Lenz Score`, `Verification ID`, `Claim`,
`Key Finding`, `Executive Summary` and `Sources` in its sample, and then left
all nine OUT of any result that was not a finished verdict — a run that ended
in needs_input, failed, or was still processing. Zapier treats a missing field
and an empty one as different conditions, and the Zap editor builds filters
from the sample, so a filter like "Verdict is empty" tested clean while you were
building and then matched nothing on a live run. Nothing failed and nothing was
logged. They are now present and empty on those results, the same way the
failure fields already were.

`Passed` is empty rather than false on a result with no verdict: false would say
this claim did not pass, and nothing was checked.

**Sources are whole citations now.** Verify a Claim returned only a title and a
URL per source. The API sends five fields, always: the publication name, the
title, the URL, the **quoted passage** the verdict rests on, and the source's
publication date. A Zap could link a source but not quote it. All five are
returned and mappable, and Sources itself is now declared — it was being
returned without being declared, so it showed up in a test result and could not
be mapped into the next step.

The verdict also carries four fields it used to drop: **Language**, **Domain**,
**Warnings** (caveats the conclusion attached to this verdict, one line item
each) and **Created At**.

**Assess's per-claim fields can be mapped.** The action returns a claim, verdict,
confidence, passed and verification URL for each claim it assessed, but declared
only Status and Message — so the verdicts showed up in a test result and could
not be mapped into the next step. All five are declared now.

**Language is now a dropdown.** It was a free-text box described as "ISO 639-1",
but the API accepts exactly twelve codes — `en es de fr it pt nl sv da no fi bg` —
and refuses anything else with a 422. A 422 fails the run, so a Zap with
`English`, `en-US` or an unsupported code in that box failed EVERY time it ran,
and nothing in the editor said why. The dropdown can only offer values the
server accepts. If you have a Zap with a hand-typed value, re-pick it from the
list.

Two things about that field that were never written down:

- **It sets the language of the ANSWER, not of your input.** Lenz never inspects
  what language your text is in — this field alone decides what comes back.
- **Blank means something different on Ask Follow-Up.** On Verify a Claim,
  Assess and Extract Claims a blank field means English. On Ask Follow-Up it
  means the language the verification is stored in, so you can ask in English
  about a Spanish verification by leaving it blank.

Extract Claims gains a third Status value, `no_match`, which means claims WERE
found and the Focus excluded all of them. It is only reachable when a Focus is
set, so nothing that ran before this release can start returning it. It arrives
with a **Message** saying why the list is empty, because an empty list from a
Focus looks identical to "nothing here" otherwise. The unfocused claims are
deliberately never substituted.

**The trigger is account-wide, and always was.** It fires for every completed
verification the account owns, whichever surface produced it — a check run on
the website, through the MCP server, or with a different API key starts this Zap
too. The docs said "under the connected API key", which was wrong. Nothing
changed here except the wording; if that is not what you want, filter on
something the Zap can see, such as Domain or Verdict.

## 1.3.2

- Fix create/extract_claims and create/assess: the example data shown while
  building a Zap now matches what the API really returns.

The Zap editor builds Filter and Paths steps from the example each action
shows, so an example value the API never sends teaches a filter that matches
nothing on a live run — and says nothing about why.

**Extract Claims** showed `Status: ok`, and the API sends `ready` when it
found claims or `not_a_claim` when it did not. `Domain` was lowercase where
the API capitalises it, on Extract Claims and on **New Verification
Completed**. `Identified Claims` showed a single entry, a shape the API never
produces: it carries the complete list when more than one claim was found and
is empty when only one was. `Presumed Intent` showed `informational`, which
reads like a fixed set of options but is a free-text sentence.

**Assess (Fast)** declared a `Message` output but left it out of its example,
so a filter on it tested clean in the editor and behaved differently live.
Message and Candidate Claims are now present on every result, empty when
there is nothing to report.

**What to check in your Zaps.** A Filter or Paths step built on Extract's
Status before this release needs `ok` changed to `ready`, and a lowercase
Domain capitalising. Anything branching on Presumed Intent, or on Identified
Claims having exactly one entry, was never going to hold — use the Claim
field for the single-claim case. Nothing was renamed or removed, and the
request each action sends is unchanged. The values worth filtering on are now
listed in [README.md](README.md#values-to-filter-on).

## 1.3.1

The input on **Assess (Fast)** is labelled **Claim** instead of **Text**,
matching the API's vocabulary: a document is `text` (**Extract Claims** keeps
that label), a claim is `claim`. Label and help text only: the field key saved
in existing Zaps is unchanged, and so is every request the integration sends.

## 1.3.0

Lenz replaced its six per-endpoint quotas with one credit pool per account.
A refused call now names what it costs beside the balance that refused it,
so it is clear whether the answer is a top-up or a plan change.

- Update create/verify_claim, create/assess and create/ask: an out-of-credits
  error reports the cost of the call and the credits left, and still halts the
  Zap without counting toward the error rate that turns a Zap off.
- Update create/extract_claims: extract spends no credits. It keeps its own
  daily fair-use cap, which waits and replays rather than failing.

## 1.2.2

- Update create/verify_claim: a failed
  verification returns failure_reason, failure_class and retryable as fields
  you can map, so a Filter or Paths step branches on why it failed instead of
  parsing the error text. failure_class is one of upstream_unavailable,
  insufficient_evidence, invalid_input, cancelled or internal. The fields are
  present and empty on a successful run, because Zapier's Filter treats a
  missing field and an empty one as different conditions.
- Update create/verify_claim and create/assess: when Lenz is shedding load or
  a model provider is down, the action waits the interval Lenz states and
  replays, instead of failing the run.
- Fix create/verify_claim: a callback that arrives before the pipeline settles
  reports processing rather than failed.

## 1.2.1

- Update create/verify_claim, create/assess, create/extract_claims,
  create/ask and trigger/new_verification: rewrote the descriptions, and moved
  the webhook-secret requirement into help text where Zapier asks for it.
- Fix: removed the connection label, which showed the account's plan tier.

## 1.2.0

- Update create/verify_claim, create/assess, create/extract_claims,
  create/ask and trigger/new_verification: Lenz failures now map onto Zapier's
  error types. Running out of credits halts the Zap instead of counting as an
  error, a rate limit waits and replays, and a rejected key prompts a
  reconnect.

## 1.1.0

- Update create/verify_claim and trigger/new_verification: added key_finding,
  one sentence stating what the check established.

## 1.0.0

Initial release. Verify a Claim, Assess (Fast), Extract Claims and Ask
Follow-Up actions, a New Verification Completed trigger, and an API-key
connection tested against /me/usage.
