# Pi AI service

Run with Node 22+: `node ai/service.mjs`. Dependencies are the application's installed
`@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, and
`@earendil-works/pi-coding-agent` (checked against 1.9.0).

The service owns AI drafts and reviewed writes for single-spec generation. Case adjustments
are memory overlays owned by the frontend and passed to the Rust runner; they never write a spec.
The Rust runner owns execution,
pause/resume, page snapshots, Cypress parser validation, and any approved page script execution.
No AI tool writes files or executes shell/browser scripts.

## JSON Lines contract

One UTF-8 JSON object per line on stdin/stdout:

```json
{"id":"transport-1","command":"ai_adjust","args":{"id":"ui-job-1","project":"/project","spec":"cypress/e2e/home.cy.js","test":"首页标题","instruction":"根据页面结构更新定位器","pageContext":"{\"url\":\"http://localhost/index\"}"}}
```

Responses are `{id,ok,data,error}`. `id` is the transport request ID, `error` is `null`
on success and a string on failure, and `data` is `null` on failure. Transport IDs must be
unique while pending. Responses may arrive out of order; correlate them using `id`.
Requests normally allow 4 MiB. Internal `ai_run_report` / `run_report` requests allow
32 MiB to carry the separately limited 24 MiB evidence object plus its summary and envelope.
Valid JSON requests that exceed their limit still receive an error with their original ID.

Streaming notifications are:

```json
{"event":"ai-event","data":{"id":"ui-job-1","type":"text_delta","text":"正在生成"}}
```

Events use `args.id` when supplied, otherwise the transport ID. Event `type` is one of
`started`, `text_delta`, `tool_execution_start`, `tool_execution_end`, `completed`,
`cancelled`, `error`, `model`, `finalizing`, and `repairing`. Started includes `spec` and `test`; model
includes `provider` and `model`; finalizing announces that source reading has stopped and
the final proposal is being prepared; repairing announces that an incomplete model response
is being retried; tool events include `toolName`, `path`, and `isError`, completed includes
`proposalId`, and error/cancelled include `text`.
If the model's first final response is malformed or has an empty `updated`, the service makes
one repair request in the same session without tools. It still stores nothing unless the
repaired proposal passes the normal validation and snapshot checks. `completed` means the
proposal is ready, not that a file or page changed.
All commands also accept the same name without `ai_`.

| Command | Args | Result |
| --- | --- | --- |
| `ai_settings_get` | `{}` | Public settings + `hasApiKey` |
| `ai_settings_save` | `{settings: {...}}` or a settings object directly | Public settings + `hasApiKey` |
| `ai_skills` | `{project}` | Array of `{name,description,path,filePath}` |
| `ai_generate` | `{project,instruction,skillPath,spec?,test?,pageContext?,id?}` | Proposal |
| `ai_adjust` | `{project,spec,instruction,test?,pageContext?,caseDescription?,steps?,sourceOverride?,id?}` | Memory-overlay proposal (no Skill required) |
| `ai_apply` | `{project,proposalId}` | `{proposalId,specPath,backupPath,fileChanged,pageScript}` |
| `ai_project_generate` | `{id,source:"url"\|"project",url,instruction,pageContext,project?,skillPath?}` | Batch project draft |
| `ai_project_save` | `{projectId,projectName,destination?}` | `{projectId,projectPath,files}` |
| `ai_cancel` | `{id}` or `{requestId}`; `{}` cancels all | `{cancelled: [clientIds...]}` |
| `ai_requirements_parse` | `{name,content}` (base64 bytes) | `{name,text,blocks,warnings,sha256}` |
| `ai_cypress_status` | `{project}` | `{ready,code,version,message,node,folder,binary}` |
| `ai_cypress_install` | `{project,id?}` (desktop main window only) | Cypress readiness after installation and verification |

`ai_generate` requires a selected discovered Skill. Its default output path is
`cypress/e2e/ai-generated.cy.js`. `ai_adjust` requires an existing spec and accepts an empty
`instruction` when the user supplies a page, case, or step adjustment description. Its UI
sends `skillPath: null`. `steps` contains `{index,command,description}` for selected steps.
Page context may be a JSON snapshot string or an object and is included in model context as data;
the desktop host includes both `currentPage` and `requestedPage` when a WebView is available.

Adjustments return complete spec contents. `sourceOverride`, when present, is the current
memory version, and the proposal's `original` must match it exactly. After review and parser
validation, the frontend stores `updated` by project and spec and passes selected versions as
`run_specs.request.overrides`. Subsequent adjustments build on that version. Restoring removes
all adjustments for the current spec; the next run reads the disk source. Overlays disappear
when the app closes. They are limited to 1 MiB per spec, 100 specs and 4 MiB per run.
`ai_apply` rejects adjustment proposals; it only writes proposals from single-spec generation.

A proposal is `{proposalId,summary,specPath,original,updated,pageScript}`. `original`
and `updated` are complete file contents. `pageScript` is a proposed, synchronous page
change and is empty unless needed. The service never runs it. The caller must display
and review the proposal before applying it, and separately handle page script execution.

`ai_apply` accepts the stored proposal ID, not replacement content from the client. It
checks the canonical project and exact current source (including whether the target
existed), rejects symlink paths and writes outside `cypress/**/*.cy.{js,jsx,ts,tsx}`,
backs up an existing source, and atomically replaces the spec. New specs have
`backupPath: null`. A page-only proposal returns `fileChanged: false`. Applying consumes
the proposal. Review or validate `updated` using the runner parser before applying;
parser validation and rerunning the selected case belong to the caller.

## Manual retry and continuation

Generation uses a configurable total deadline: `requestTimeoutSeconds` defaults to 300,
accepts safe integers of at least 30 seconds with **no business maximum**, and covers
initialization, reading, generation and the existing single bounded format repair. Long
host deadlines are rearmed in timer-safe chunks; Node's 32-bit timer range must not turn
a large duration into an immediate timeout. Feedback uses the current configured deadline.
The desktop generation reply waits for Node's configured deadline/cancellation or process
exit, not a fixed 600-second IPC cap; other commands keep their transport timeout.
Timeouts report the budget and last phase as **errors**, not user cancellations. There is no
automatic network retry; SDK retry remains disabled.

The batch/single generation UI and AI adjustment drawer expose **重试生成** and **继续生成**
after failure. Retry uses the current form inputs and a new request/session. Continue uses the
original session and request evidence, including completed read results and any retained
partial response (at most 200,000 characters carried as untrusted JSON reference data;
the SDK itself omits aborted assistant turns); it asks for a complete new JSON proposal,
not a concatenated tail. It does
not refresh the page or re-read project files. User edits, re-probing, restoring an overlay,
changing the target/project, reset and cancellation invalidate the UI continuation.

On a resumable failure an `ai-event` error includes `canContinue:true` and an opaque
`resumeToken`. Submit `{id:"new-client-id",resumeToken:"..."}` to the **same** generation
command (`ai_project_generate`, `ai_generate` or `ai_adjust`). The token is single-use and
must not be logged or persisted by the caller. The desktop uses the original command, so
normal Rust parser checks, draft review and write/overlay approval still apply. Continue
cannot change the original prompt, target, tools or credential route. Model/credential/config
changes reject continuation; changing only the local deadline is allowed. Single-spec
continuation also checks the current disk snapshot.

The service first aborts and settles the old request (at most two seconds). It only retains
idle sessions with messages at most 2 MiB, at most four checkpoints, for 15 minutes, and at
most three manual continuations per original task. Continuation disables all model tools.
Context is **memory-only**: service/app restart, expiry, explicit cancellation, failed startup,
oversized context or failed abort settlement require retry instead. Cancellation during abort
settlement discards context, never re-enables continuation. Source files and incomplete
projects are not saved; successful results remain proposals needing review.

## Static response compatibility

The shared Rust parser used by proposal validation, documentation and execution accepts
named static response objects, for example:

```javascript
const captchaStub = {statusCode:200,body:{code:0,msg:'ok',data:{captchaId:'cap-0001'}}}
beforeEach(() => {
  cy.intercept('GET','/api/v1/auth/captcha',captchaStub).as('captcha')
  cy.visit('/login')
  cy.wait('@captcha')
})
```

Nested literal arrays/objects and earlier static scalar/object references preserve JSON types;
each expanded object/array is bounded to 1 MiB. Suite, test and hook callback declarations
are isolated from sibling scopes. Helpers use objects available when the helper is declared,
not an unrelated caller's shadowed object; forward object closures are rejected. This is static
substitution, not general JavaScript evaluation: computed keys, spreads, getters, dynamic
response factories and later object mutation are rejected. When a named static object is
consumed, non-static statements (including declaration initializers) and then/window/task/on
or request-handler callbacks anywhere in that spec are rejected rather than silently ignoring
their effects. Checks are shared across hooks, cases and helpers, without leaking their values.
Unused objects in older callback-heavy specs do not by themselves tighten legacy handling.
Named command option bags use the same timeout/force values as inline options.
Root array declarations are not newly supported.
Named response objects were unsupported in older installed builds; rebuild/install the Rust
runner for this feature. Generation/adjustment prompts prefer inline static response objects
for compatibility, without removing intercepts, aliases or assertions to bypass validation.

## Classified case-script output

New `ai_project_generate` requests require `outputLayout:"case-per-file"` (also the omitted default).
It produces one independent `it`/`test`/`specify` case per script, grouped by functional category:

```text
cypress/e2e/login/required-fields.cy.js
cypress/e2e/login/invalid-password.cy.js
cypress/e2e/register/required-fields.cy.js
```

Category and file names use lower-case letters, digits and hyphens; Windows device names are
rejected. Paths have exactly one category directory below `cypress/e2e`. Each file carries its
own necessary setup/hooks and assertions; no generated helper import or execution-order
coupling is needed. AI chooses categories from the selected evidence; semantic categorization
and coverage remain review responsibilities.

The existing production Rollup parser counts actual case call nodes without executing code,
so strings/comments cannot masquerade as cases. Zero/multiple cases or skip/only modifiers
are rejected, as are conditional/loop/helper registration, aliases of registration functions, and imports. Add, manual edit and save all recheck this contract; failures do not write partial
projects or consume the prior valid draft. The Rust command parser still independently
validates runnable Cypress semantics before desktop approval/save. No dependencies were added.

The internal project store retains `outputLayout:"batch"` for historical multi-case projects;
new project generation rejects that layout before a model request. The UI's reset restores
classified output. Single-spec generation from the source selector also requires a category
directory and one case; its default path is `cypress/e2e/generated/generated-case.cy.js`.
Updating a historical selected case preserves unrelated cases and hooks.
The layout is host-owned draft metadata, not a model-selected field, and persists in
`.ttt-project.json`. Initial generation, finalization, the existing bounded repair and manual
continuation all retain its instructions and validation; a continuation cannot downgrade it.
Existing file-count and size limits apply. The UI now consistently calls automation evidence
“自动化用例”, while internal `automationSpecs` fields remain compatible.

## Batch projects and link probing

The generation page can work without an opened Cypress project or a prior test run.
Rust command `probe_page_url({url, ignoreCertificateErrors?: boolean})` opens a separate reusable system WebView, waits for a
readable and stable DOM after DOMContentLoaded (without waiting for every image or third-party
resource), removes scripts/password/hidden inputs and form values, and returns
`{url,title,readyState,html,links}`. An `interactive` snapshot is labelled as still loading some
resources. Reusing the window first clears its old document so slow navigation cannot return
stale evidence; probe requests are serialized. `npm run test:probe` verifies a ready DOM with a
never-finishing image and delayed navigation through the running macOS desktop app. The window stays available for login and reprobes, independently of
any paused runner window. A redirect is shown as the captured URL. This is page observation;
it does not crawl every linked route or infer hidden authenticated behavior.

On macOS, `src-tauri/Info.plist` grants `NSAllowsArbitraryLoadsInWebContent` so user-selected
HTTP test pages can load in WKWebView. This is a web-content exception, not global
`NSAllowsArbitraryLoads`, and it does not trust invalid HTTPS certificates. HTTP still transmits
plain text and should be used only in trusted test environments. The HTTPS certificate switch
cannot fix an ATS `NSURLErrorDomain -1022` HTTP block. Rebuild and restart the installed app after
changing this bundle metadata; editing JavaScript alone does not update the running application's policy.
`npm run test:ats` compiles disposable, hidden macOS test bundles and verifies the exact ATS error
without the exception, successful HTTP content with it, unchanged Foundation URLSession restrictions,
and rejection of self-signed HTTPS. It uses a dotted loopback hostname (`127.0.0.1.nip.io`, requiring DNS)
and an owned local server, not a business site; it does not access the running ttt app or change system
trust. `TTT_TEST_ATS_PLIST` can point at a generated app's Info.plist to validate the merged policy.

The runner and link probe display the same session-wide **ignore HTTPS certificate errors** switch,
initially off and never persisted. Explicit opt-in on either page also applies when opening and
running a generated project. Disabling on either page revokes it for both and discards the probe
snapshot. Both controls are locked while probing, generating/saving, or running. Omitted API
options still default to verification. On macOS,
a per-window WKNavigationDelegate handles server-trust challenges and forwards other callbacks
to Wry; Chromium uses an isolated process flag and Firefox uses `acceptInsecureCerts` in BiDi.
Switching policy replaces the window/session; bypass-mode WebViews use a nonpersistent data store,
so accepted connections cannot carry into strict mode. Switching may require logging in again.
The main UI, AI service connections and system trust store are unchanged. Other-platform WebView
bypass is rejected explicitly (Chrome/Firefox can still be used). Enabling bypass weakens connection
security and is intended only for trusted test environments, not certificate-security assertions.
`npm run test:certificates` exercises a temporary self-signed HTTPS server through the running desktop
app: default/off rejects, on succeeds, and off rejects again for probing and all installed browsers.

Selecting a logged case with a literal `should/and("have.attr", "href", target)` opens the last
asserted href in the held system WebView, without rewriting the spec or adding a test command.
Relative and protocol-relative targets are resolved against the project's baseUrl. The UI waits
for an acknowledged pause when running and never automatically resumes. `navigate_test_page({url})`
validates an absolute HTTP(S) URL (no embedded credentials, at most 8192 characters), requires an
editable held WebView, preserves its certificate policy, clears old evidence, and returns the
actual URL/title/redacted DOM. Non-WebView browsers are explicitly unsupported. The AI drawer
still opens only on the AI-adjust button; selecting a case can navigate while the drawer is closed.
Loading locks rerun/project switching/resume controls, and a case without an href only selects its
editor. `npm run test:navigation` verifies real navigation and pause safety with a temporary local site.

System WebView `cy.visit()` creates a fresh document even when revisiting the same hash URL
or changing only its fragment. It first replaces a matching document with `about:blank`,
then loads the target, retaining cookies/storage and installed network hooks. Otherwise a
same-document fragment navigation can leave the old navigation marker in place and falsely
time out after 15 seconds despite a complete DOM. `npm run test:visit` checks repeated and
changed hash visits plus reload against a temporary local site. Navigation timeout messages
distinguish waiting for document readiness, script-context recovery, and navigation movement.

The five generation sources are independent checkboxes. At least one must be selected:

| UI source | API source | Evidence and adapter Skill |
| --- | --- | --- |
| 页面生成 | `link` | Required captured page snapshot; `page-test-design` |
| 代码生成 | `project` | Opened local source project; `code-test-design` |
| 用例生成 | `tests` | Only selected `automationSpecs`; `case-test-design` |
| 文档生成 | `requirements` | Pasted/uploaded `requirementsText`; `docs-test-design` |
| 手动生成 | `manual` | Separate, nonempty `manualText`; `manu-test-design` |

`test-case-design` always merges evidence, rules, test points and cases, then reviews them.
Source adapters load only for selected sources; a custom review Skill may be appended. Selecting
the legacy `code-test-design` in the Skill dropdown does not authorize project reads. The UI
shows the composition. Rules and observed implementation remain distinct; conflicts and unknowns
stay visible rather than changing expected results to match code. Design methods include
equivalence classes, boundaries, decision tables, state transitions and constrained pairwise
combinations when relevant. General generation instructions remain separate from manual evidence.

The host appends `runner-api`, `auto-generation` and `auto-review` whenever it asks for a
script, including adjustments without a user-selected Skill, QA candidates and report iterations.
The bundled [API manifest](../.agents/skills/runner-api/references/api.json) is injected as
`runnerApi` independently of user Skill overrides and embedded in `ttt-core` at compile time.
Update the manifest, implementation and behavior tests together, then rebuild both runtimes.
`args` lists positional slots (`min` defaults to their count); `from` constrains the previous
subject, `yields` sets the next one, and assertion arity excludes the assertion name.
Manifest v6 adds static project fixtures, cookie lists/deletion and scoped local/session
storage operations. Fixture lookup is restricted to `cypress/fixtures` (UTF-8, 1 MiB).
Storage getters yield strings or null, and are ttt extensions. Attempt numbers are local
to a single case within a round. Only the final attempt contributes assertion evidence
to the final-state review. Earlier failures remain in `attempts` and raw events; a
recovered case is `flaky` and counts as one pass, without triggering another round.

The manifest uses `note` for argument-dependent results. DOM traversals are replayed in
chain order when checking an assertion; earlier actions are not replayed. `its('length')`
yields a number, including zero. `invoke('text')` reads concatenated text, `invoke('val')`
and `invoke('attr', name)` read the first match, and `invoke('val', value)` sets the
collection without dispatching input/change. `have.attr` with only a name yields text;
the negated form yields undefined. Supplying a comparison value, even `''`, preserves
the element subject. Test missing attributes with `be.undefined` after `invoke('attr', name)`.

`actions` describes the single-target rule. Preflight and dispatch share `typeKeys`;
use `type('{selectall}Ada')` to replace text, `clear()` for empty text and `blur()`
to commit an edit. Ordinary clicks retry while the target is disabled, covered or
moving. `force` is click-only. The runner retries only an explicit pre-dispatch block;
a lost action response is a failure with an unknown outcome. Check evidence before
submitting again. DOM events are synthetic, not trusted OS input.

Use `cy.wrap` for explicit static JSON data. A regular alias preserves its subject and
is local to one test, including its hooks. `get('@name')` repeats DOM and page queries
without replaying actions. Wrapped data and completed exchanges are snapshots. Register
`cy.wait('@save').as('saved')` once to check several fields via `cy.get('@saved').its(...)`.
Only intercept aliases support `wait` and `.all`.

`then`, `should` and `and` accept a restricted single-parameter arrow callback with
`expect` statements and read-only `const` declarations rooted in the parameter. For
example, `.then(r => { const row = r.response.body.rows[0]; expect(row.id).to.eq(42) })`.
Element collections support `find('CSS')`, `first()`, `length` and `text()`. There are
no assignments, control flow, nested commands, or return values. `then` reads once.
For DOM and page queries, `should` and `and` retry the complete group against one
snapshot at a time. Static URL construction can use `encodeURIComponent` and known
scalar template substitutions. See `runnerApi.callbacks` and `runnerApi.staticUrl`.

Only portable commands are eligible for drafts. Missing capabilities belong in the summary
as 待支持, with the test point, expectation and missing API. This is distinct from missing evidence.
If no point can be automated, `{"unsupportedOnly":true,"summary":"…"}` surfaces that explanation
without registering an empty proposal or requesting a replacement script.

The desktop checks proposals before applying, preparing or saving them. It rejects unsupported
command variants, invalid subjects/options, dynamic command callbacks and cases without assertions.
Historical design extraction can describe a broader subset than execution; `designMin` is for
that purpose only. `from` alternatives are separated by `|`. Two-argument `intercept(method, url)`
observes page fetch/XHR; a third static response mocks it. Register before the trigger in each
case or `beforeEach`. `wait('@alias', {timeout: 20000})` consumes one completed exchange,
including HTTP errors, while `get('@alias.all')` counts starts. Read `request.url`, `request.method`,
`response.statusCode`, or a dot path such as `response.body.rows.0.id` with `its`. Use numeric
status codes and typed JSON scalars. Bodies must be readable text or JSON up to 1 MiB each.
Mocks and HTTP status alone cannot prove business success. Legacy
`then` conversions are limited to known patterns; they are not a JavaScript runtime. Explicit
`viewport` requires Chrome or Firefox. Static validation cannot establish a business result.

For trusted **existing disk specs** only, the desktop main window can select `rust-node`.
The first `cy.task` starts `project-tasks.mjs` and loads the project's JS/CJS/MJS config
with its installed dependencies. `e2e.setupNodeEvents` may register only `task` handlers.
Handlers share state for one run and can return promises. Pass one static JSON value or
omit it; return JSON (up to 1 MiB), including explicit `null` for no result. The command
`timeout` overrides `taskTimeout` (default 60 s). A timeout or stop closes the process;
the transport never resends a task. Plugin output goes to stderr, outside the result stream.
A disk-spec `then` can enqueue several tasks and nested `cy` chains (up to 64 expanded
commands per block and six levels). Dynamic arguments use the callback's snapshot.
All synchronous checks must pass before dispatch. The nested work runs in order before
the outer chain resumes, with individual command events, timeouts and stop boundaries.
The final command yields its subject, including typed JSON returned by a task. A final
`return cy...` is allowed; mixing a synchronous return with commands is rejected.

Element callbacks support scoped `find`, `filter`, `eq`, `first`, `last`, length, text,
HTML, attributes, class membership, values and `css('display')`. The display test
`m.length > 0 && m.css('display') !== 'none'` only reads the first match. Single-argument
helpers may collect trimmed text columns per row with `each` / `querySelectorAll` /
`forEach`. String lists support ordered `deep.equal` and unordered `have.members`.
Logging `JSON.stringify(t.slice(0,N))` preserves the full text for synchronous checks.
A terminal `if` may guard a native click by node presence or collection length. This
runs once, on the same node as the observation, before the queue. Only a positive
presence check on that target may precede the click. Skipped and disabled targets are
reported separately. Verify resulting application state with a subsequent assertion.

Restricted `intercept` handlers can reply by ordered `if` / `else if` branches with a
default response, or set a local with a query ternary immediately before `req.reply`.
Each condition compares a query field or its `String` conversion with a string using
`===` or `!==`. Static rows may use a simple object factory and a fixed-length
`Array.from` (up to 1,000 rows and 1 MiB). General JavaScript is not evaluated.
Multiple local counters (`n++`, `n += 1`), flags (`seen = true`) and captures can bind
to one route. Without a reply, the handler only observes the original request.
Read counts inside a zero-parameter `then`; direct top-level task concatenation uses
the initial value at queue construction. Consuming an alias does not reset its count.
A route can assign `req.query` or `req.body` to a local initialized to
`null`, or push it into a local empty array. An optional query condition filters the
individual capture or counter, not the `.all` total. Requests are recorded at start,
independently of response order or `wait`.
A history holds up to 64 entries and 1 MiB; overflow and unreadable request bodies fail
the read. Multiple tasks can observe separate captures in one callback. A task can use a
prefixed `JSON.stringify` result; assertions can inspect constant indices, scalar
`String` conversions and `history.map(q => String(q && q.type))`. `window().then` also supports a
local derived from `document.body.innerText.trim()` (the application document) or
`win.localStorage.getItem('key')`. Only UTF-16 text length or storage presence may be
logged alongside a location field. The same callback can also read and log the count from
`win.document.querySelectorAll('static CSS').length`. Failed synchronous checks cancel the entire queue.
These extensions are for disk specs only. They do not enable callbacks or tasks in AI
drafts or the HTTP bridge. Use official Cypress for general JS.

V5 disk specs can convert a native `querySelectorAll` list with `Array.from` (at most
1,000 nodes; overflow fails). Node arrays support `find`, `filter`, `some`, `every`
with pure text predicates against a literal string (`===` or `includes`), and `map`
of raw, trimmed or whitespace-normalized text. String arrays preserve empty entries
and duplicates, support constant indices, length, exact membership, ordered equality
and unordered member equality. `map(t => t.slice(0,N))` may shorten a task log while
the original collection remains available for assertions. `each` can collect normalized
text using an expression push. Arbitrary projections and mutable loops are unsupported.

Document callbacks read the application `querySelector`, `querySelectorAll` and
`body.innerHTML`. An explicit `node ? !!node.querySelector('CSS') : false` guards the
same local node; an unguarded child lookup on a missing node still fails. `eq` / `not.eq`
can compare two declared DOM scalars of the same type in one `then` observation.
Complex document arrays cannot share a callback with location, storage or route reads;
the V4 direct selector count and location combination retains a single page turn.
A standalone window callback with a literal localStorage key and value is lowered to
the existing storage command. Direct undefined properties in a static intercept response
object are omitted according to JSON serialization; explicit null remains null.

Before a Rust + Node visit, a document-start hook observes uncaught script errors and
fails the current case before later tasks run. It reports only the exception type;
Chrome can supplement a redacted `Script error.` event from CDP. Resource load events
and unhandled promise rejections are outside this listener. Runtime expect failures
carry original source lines and assertion indices. The UI opens and highlights that
round's captured source, with line numbers kept out of copied code. See
[the V5 acceptance record](../CYPRESS_INTEGRATION_ESTIMATE.md) for results and remaining work.

The completed V5 disk extension also compiles bounded local `let`, `each`/`forEach`,
conditions, collection expressions, pure helpers and block callback arguments to a fixed
AST. It never evaluates spec source. Each observation prepares all checks and arguments;
checks must pass before any task dispatch. Synchronous returns must be final complete
JSON or undefined and cannot mix with tasks. Helper callbacks retain their caller's
lexical static values. Plans have step, depth, operation, task and byte limits; runtime
type errors remain failures even after structural preflight.

Dynamic replies can use decimal `Number` conversions yielding safe integers, arithmetic,
and `Array.from` with a computed length in 0..1000 plus pure record factories. Fetch/XHR
and native resource responses share a restricted pure subset (no `JSON.stringify`);
status codes are 200..599 and delays 0..300000 ms. Native delays are queued without
blocking other protocol traffic. State mutations, dynamic storage, events and Vue access
remain V6 work. See the latest V5 acceptance section in
[CYPRESS_INTEGRATION_ESTIMATE.md](../CYPRESS_INTEGRATION_ESTIMATE.md).
These capabilities apply only to explicitly selected trusted disk specs with Rust + Node;
the public manifest and AI generation scope are unchanged. Manual regression creates no
round or exploration artifacts. Count completed task events once, excluding running events.

V5's second batch lowers pure request history operations in source order: `filter`
by a static scalar or `!= null`, `map` of a field, scalar `String` conversion or
a static object projection, constant property/index reads and `list[list.length - 1]`.
Each callback uses one captured request snapshot. Nested commands may append new
requests, but prepared logs and checks keep their initial values until another `then`.
Plans have at most 64 operations, 64 array entries and 1 MiB of output; object projections
have at most 32 unique fields. Predicates and projections never execute source JS.
Mapped undefined entries retain their identity through later reads and filters even
though JSON array logs show null. Objects omit undefined properties. `deep.equal`
compares projected object arrays in order; `have.members` supports scalar members
with duplicate counts. An empty last item is undefined, and reading its fields fails.
These disk-spec extensions do not enlarge the public API used for generated drafts.

V5's third batch also projects data at request start, for example
`seen.push({name:req.query.name,id:req.body.row.id,current:String(req.query.current)})`.
A single projection may read both query and body from the same request. Named fields
must be unique (at most 32); dotted paths have at most 32 segments. Missing terminal
fields are omitted, while explicit null, false, zero and empty strings remain typed.
Missing or null intermediate paths fail the read. `let q=null` followed by `q={...}`
replaces the latest object rather than merging its previous fields.
`seen.push(String(req.query.current))` builds a scalar string history; supported inputs
are strings, safe integers, booleans, null and missing terminal fields (`"undefined"`).
Arrays, objects, non-integral numbers and unsafe integers are rejected by this conversion.
JSON numbers `1.0`, `1e3` and `-0.0` become `"1"`, `"1000"` and `"0"` respectively.
Uncast individual fields must be collected inside an object. Dynamic keys, fallbacks,
arithmetic and arbitrary callbacks remain unsupported. Query conditions filter captures,
not the `.all` total. A projection without reply still listens to the real response.
Histories retain the 64-entry and 1 MiB limits, including duplicated projected data.
Raw captured arrays support ordered `deep.equal`; unordered `have.members` still
requires scalar members and preserves duplicate counts. These are trusted disk-spec
extensions only, with no change to the manifest used for generated drafts.

Only `link` requires page probing. Document/manual-only generation needs no opened project;
tests require an opened project but grant no general code-reading access. Unselected stale inputs
are removed before prompting. The read tools permit the composed Skill directories and, only
when `project` is selected, the source project. Generation produces reviewable drafts, without
running tests. All modes use the same saved model, streaming, cancellation and continuation.
Drafts have `{projectId,projectName,summary,baseUrl,source,sourceProject,pageUrl,designSkills,files,documentation?,documentationRevision,artifacts?}`. Model
specifications are `{path,content}` under `cypress/e2e/` with a `.cy.js/.jsx/.ts/.tsx` suffix. The host
also emits reporting helpers and generates `cypress.config.js` so the requested URL and spec discovery pattern stay consistent. The host sets
`e2e.supportFile: false` because these standalone batches do not emit a support file; official
Cypress can therefore load them without searching for `cypress/support/e2e.*`. Rust
adds `{validation:{ok,files:[{path,ok,tests?,error?}]}}` after parsing every spec and rejects
saving if any spec is invalid.

The UI groups the page link/probe/certificate controls, Skill/refresh controls, and instruction
heading/generate/cancel controls into compact rows. “用例生成”, streamed output, and batch review
are expandable sections; generation and stream sections close on completed output while review
opens. Captured page JSON has an editor: validated manual edits are marked `edited: true` and used
as generation evidence, never executed. Unsaved edits block generation until saved or cancelled.

Before saving a batch, each specification has an editor. `ai_project_update({request:{projectId,
files:[{path,content}]}})` updates only existing spec contents, preserves host config/provenance,
consumes the old draft ID, and returns a new ID. It never calls the model. Each edit is limited to
1 MiB UTF-8, all specs to 2 MiB, and paths/config/NUL/empty content are rejected. Rust reruns the
parser on every resulting spec and grants save permission only to a valid new ID; invalid edited
drafts remain reviewable/editable but neither they nor stale IDs can be saved. Failed input checks
leave the previous draft unchanged. The UI preserves the chosen name/destination and disables save
while an editor is dirty. Editing applies to unsaved drafts only; saved projects are not overwritten.
`npm run test:project-edit` uses temporary settings, the actual SDK with a local SSE mock, and an
otherwise unused desktop bridge to verify invalid edit rejection, correction, save/load/run.

`ai_project_save` consumes a reviewed, validated draft and creates a new directory under
`destination` (or the settings default). Existing directories are never overwritten. Every
batch has its own configuration, grouped specification files, and `.ttt-project.json`
with creation time and source metadata. Project drafts are limited to 50 input files and
2 MiB of specification content. Unsaved drafts expire on service restart. The UI offers
opening a saved batch in the runner and preserves the original single-file generation flow
under a collapsed section.

## Generated documents and execution reports

The requirements chooser accepts DOC, DOCX, HTML/HTM, TXT, Markdown and JSON, with a 50 MiB
local parsing file budget and a separate 500,000-character single-request extracted-text budget.
Oversized text is rejected with a split-by-chapter message, never silently truncated.
Word/HTML bytes are parsed locally
by a bounded Node worker: `word-extractor` handles binary DOC, `mammoth` handles DOCX, and
`cheerio`/`iconv-lite` handle HTML and Chinese encodings. No Office, LibreOffice or Python is
required. HTML scripts and remote resources are not executed or loaded. Word/HTML output
retains the filename and paragraph/table-row IDs. Warnings accompany the imported text:
images receive no OCR, and DOC table structure, annotations and revisions may be incomplete.
DOCX has a 100 MiB expanded-size/2,000-entry guard; the worker has a 256 MiB heap budget
and a 30-second parsing deadline. Document uploads have a dedicated 72 MiB base64 JSONL
budget, also supported by the debug HTTP bridge; other AI command budgets are unchanged.
Generation passes requirements separately from the short default instruction, so the
50,000-character instruction guard does not inadvertently reject long requirements. Parse
failure leaves the previous textarea content intact. The returned digest identifies source
bytes; this command does not archive the uploaded original file.

After native parser validation, batches include an `artifacts` array with MIME/encoding/content.
The host generates these fixed files (the model must not supply auxiliary code or binary files):

- `docs/测试用例.md`: plain-language case descriptions, preconditions, ordered operations,
  expected results and cleanup. Raw command evidence stays in a separate expandable section.
  Expectations paraphrase actual assertions; missing assertions and undecoded callbacks remain
  explicitly unverified. These documents are not execution results.
- `docs/项目流程.md`: a Mermaid graph of tested pages and their related cases, with the
  explicit per-case preparation/action/assertion/cleanup sequence and business operation outline.
- `docs/项目流程.png`: tested page nodes linked to case flows. Ordered step nodes preserve
  assertion positions and explicit multi-page visits. Dashed links mean page association; solid
  arrows mean order within one case. Cases remain independent; numbering is not an execution
  dependency or a promise of scheduler order. Implicit navigation/dynamic callbacks need review.
  Long flows continue in `项目流程-02.png`, `项目流程-03.png`, etc. Markdown links each page
  in order. Each PNG stays within 60 million pixels. The renderer keeps consecutive cases in
  the same module together when they fit, otherwise splits by case, then by step or text line
  for an oversized case. Continuations retain the original case ID.
- `docs/业务流程与测试点.xmind`: two right-oriented sheets. Operations use current scope,
  list/create/edit, decision table, state transitions, submissions, details, lifecycle and review.
  Cases use module → feature → ID/title (P0/P1/P2 labels when supplied) → exactly three branches:
  preconditions, steps, expected results. Preconditions include sourced environment/data; expected
  results separate rule source/judgment, code behavior, assertions, pending static review and
  unexecuted status. Evidence stays in topic notes. Both JSON and XML share this structure.

Generation requests also ask for optional `documentation` (maximum 256 KiB):
`{operations:{"新建":[{text,source}]},pages:[{url,title,source}],cases:[{specPath,title,module,feature,
priority,source,description,preconditions,ruleSource,ruleExpected,codeBehavior}]}`. Case titles match
complete parser titles (suite segments joined by ` / `); paths must belong to the proposal. Rules
require independent sources; metadata is a reviewable proposal, never proof of successful review
or execution. Missing operation sections remain explicitly unknown; legacy specs can supply
category-labeled operations, visits and hooks without inventing business rules. Mismatched case
metadata is reported as ignored. Source revisions bind this metadata to the specs; manual edits
clear it, and saved-project backfill ignores stale metadata after disk edits. Old projects still
render from current parser evidence with unknown rules/priorities marked for completion.

`core::describe_spec` uses the execution parser and preserves command-chain boundaries and supported
force/timeout options. Internal baseUrl markers are translated to readable placeholders. These
artifacts recover tests plus sourced design proposals, not independently verified product behavior. Editing a
spec clears old artifacts and design metadata; generating/preparing/saving rebuilds them for the new revision. Save writes
binary contents correctly and lists paths rather than embedding payloads in the manifest. The review
page previews Markdown/PNG and provides “生成 / 刷新项目文档”, which explicitly rebuilds
all artifacts even when an earlier set exists. The preview opens the first PNG and loads
additional pages on demand.

PNG and XMind rendering use trusted Node modules (`@resvg/resvg-js` for SVG-to-PNG and `fflate` for XMind ZIP), and a CJK font
(STHeiti/PingFang on macOS; Microsoft YaHei/Noto Sans CJK on other systems). There is no model-driven
execution. Missing dependencies, invalid XML or exceeding the separate output budgets (4 MiB for
Markdown and XMind combined, 32 MiB for all PNGs) are explicit errors, not placeholder
files. Existing saved batches can use `generate_project_documents({project})`; it rejects scope or
baseUrl divergence from the batch manifest, hashes current config/manifest/specs, rechecks before
writing, and creates a fresh `docs/generated-<id>/` directory without overwriting existing documents.

The official Cypress engine checks both its npm package and matching desktop executable before
starting rounds. Missing components show **安装 Cypress** beside the bottom status message;
the footer stays visible when the runner content scrolls, including in small windows. Installation runs the bundled npm
CLI and Cypress install/verify entrypoints with the AI service's own `process.execPath`; users
need no separate Node/npm installation. Project dependencies take precedence; otherwise packages
go to `~/.ttt/cypress/packages/<version-range-hash>` (`TTT_CYPRESS_HOME` overrides the root),
and binaries use the ordinary Cypress cache or `CYPRESS_CACHE_FOLDER`. The requested semver
comes from the project's package.json, defaulting to 16.3.0. This action needs network access
when components are absent, streams progress, and leaves failures retryable. It does not
modify project package.json/specs, run tests or create rounds. Users click Run after installation.
Failed installations restore the button for retry. Windows namespace entry paths use a small
Node bootstrap that preserves the file identity, CLI arguments and project working directory;
they are not passed directly as Node's main-entry argument.
Existing-package startup failures retain their own diagnostic; they are not relabeled as
missing dependencies. Chrome/Firefox still require their respective browsers to be installed.

Desktop/CLI runs automatically save actual-result reports to
`reports/<timestamp>-<id>/report.md` and `report.html`. A flat `run_specs` response retains the real
summary and adds `report` or `reportError`; export failures never rewrite pass/fail counts. Reports
show failed/cancelled/pinned/pending states without filling unexecuted tests as passes, include memory
override names, HTML escaping/CSP/sandbox preview, and redact known credentials. Sharing still
requires checking business data. Registry snapshots are immutable and pre-redacted, including for
later key rotation. `ai_report_batch` accepts only distinct original-run IDs belonging to the same
project, never aggregate IDs or client-supplied summaries; original round ordinals are retained.
Missing exports produce a visible warning and an incomplete aggregate of available original reports.
The report registry retains the
latest 200 entries; persisted report files remain even when an ID expires or the service restarts.

Desktop runs also preserve `evidence.json`: the request, exact captured spec/override text,
timestamped raw command events, runtime version, working directory, original summary and any
interruption. Credentials are masked on string leaves while retaining JSON structure. Script
snapshots and events each have an 8 MiB capture cap; event capture also has a 20,000-event cap.
Truncation is explicit and retained in aggregate reviews. Disk snapshots are captured before
execution; concurrent external edits are not frozen, so the snapshot alone cannot prove the
executed version in that situation. Reports always use a fresh directory. Official Cypress hooks retain their
existing Markdown/HTML reports; they do not collect this desktop event evidence.

During ordinary multi-round execution, each round saves its own original report and evidence.
Only after the requested rounds finish, stop or interrupt does the UI request the trusted aggregate
(including when only one round was requested). It adds `post-round-review.json`,
`post-round-review.md` and a `setup-test-qa-skill.md` snapshot. Manual case and step runs
update current results only; they do not create rounds, persist reports or trigger exploration.
Export/aggregation failures remain visible without rewriting test counts.

The `setup-test-qa` workflow follows: evidence → rules/behavior → test points → cases → review →
requested execution → defects/revisions. Iteration follows: extract rules/cases → review →
execute with evidence → add stable reproducible paths → rereview. Its boundary and evidence
principles reference [gstack qa-only](https://github.com/garrytan/gstack/blob/8820500c42db437c2010899ab59409e2c4cd7761/qa-only/SKILL.md).
gstack `qa` can repair product code; `qa-only` tests and reports. No gstack runtime is installed.

The integrated post-round review is a deterministic evidence ledger, not an autonomous browser
explorer: exploration records start as unexecuted, accurate replay stays unverified without
initial-fixture restoration proof, failures are candidates awaiting replay/classification, and
new stable paths are not invented. Each observed terminal assertion is indexed in both single-run
and batch reviews, with its original round and a JSON pointer into that round's evidence.
Cases present only in raw events remain visible as cancelled or unreported, without adding
them to the runner's pass/fail counts. The runner does not yet emit concrete
DOM/API/persisted final values, so final-state verdicts stay `UNVERIFIED` even when execution
passed. Nothing silently fixes product code, applies test revisions or adds another test round.
The optional AI workflow described below produces separate observed exploration records; it
does not rewrite the deterministic ledger or retroactively claim business final-state verification.

Generated projects contain self-contained `ttt/reporting.mjs`, `report-format.mjs` and
`output-files.mjs`; config enables official Cypress after:spec/after:run hooks (including interactive
events) without importing the runner checkout. Older projects can get desktop reports immediately,
but official Cypress automatic hooks require regenerating a project or integrating the new helper.
Internal `ai_project_get/build`, `ai_saved_project_get/build`, and `ai_run_report` commands are denied
at the native public API. Source/specs are never modified to create these files.

Validation: `node --test --test-concurrency=1 ai/*.test.mjs src/tests/*.test.mjs`,
`npm run test:project-edit` (free desktop bridge and temporary settings), and
`npm run test:deliverables` (official installed Cypress with a local page).

## Runner rounds and reset

The toolbar includes a reset button and a round count (default 1, integers 1–100). Full selected-spec
runs execute sequential rounds using one frozen request snapshot, keep each round's logs, and
aggregate actual pass/fail totals. Failed rounds do not silently end the batch. Stop prevents any
subsequent round; row-level case/step reruns remain single executions. `run_specs` accepts an optional
`runId` (1–128 characters), echoed on streamed events. The UI rejects stale round events and namespaces
row IDs so repeated backend command IDs cannot overwrite earlier rounds. Older callers may omit it.
The source sidebar and results panel have synchronized “当前 / 第 N 轮” tabs. Historical
tabs show only that round's executed specs, captured source, logs, counts and original report.
“当前” shows the runnable selection and cumulative results. Starting another batch appends
rounds instead of clearing prior results; the session supports up to 100 rounds.
Tabs and spec selection are locked during execution or iteration. Historical specs are read-only.

Each completed round provides “根据本轮报告迭代”. Select up to 20 captured scripts, optionally
add exploration observations and iteration requirements, then generate reviewable adjustments.
The backend resolves the original report ID for the same project, verifies its evidence hash,
and rejects absent snapshots or a source version that differs from the current version. It uses
`test-case-design`, `case-test-design`, `setup-test-qa` and the three script Skills, with no general project-read access.
User observations are marked unverified; unperformed exploration/replay remain explicit. The
model must retain business expectations and failures needing classification. Page repair scripts
are rejected and categorized scripts require one case unless backed by registered QA analysis. Reviewed changes use memory overlays;
switch to “当前” and run to execute the next round. No automatic execution or product repair occurs.
Historical source/report versions remain intact after applying an overlay. Round tabs and observations
live in the current UI session and are cleared on reset, project switch or app restart; exported
report/evidence files remain on disk.

The **每轮探索与迭代** switch is on by default. After each requested round, the runner awaits
`ai_qa_explore`, new-case generation and failed-case revision before starting the next round.
Turning it off performs only the requested tests. Stop cancels the current AI job and prevents
the next test round. AI failures are visible
in the round panel without changing actual pass/fail counts. The original requested test scope
continues until reviewed changes are saved/overlaid; generated drafts do not silently replace tests.

`ai_qa_explore({id,project,reportId,specs,notes?})` loads trusted single-round evidence and composes
`setup-test-qa`, `test-case-design`, `case-test-design` and `runner-api`. It captures the held page first, then the
model may call `qa_observe` up to eight times to inspect page, links, controls, dialogs or a CSS
element. The Node tool sends correlated observation events; the native `ai_qa_observe` command
executes a fixed read-only script and returns its actual data through an internal reply. The model
cannot supply JavaScript, click, submit, navigate or issue API requests. Observation timestamps,
commands, actual values and evidence pointers are host-owned. Model output contributes hypotheses,
next observations and candidate test points with validated OBS/REPORT references. Missing WebViews,
non-WebView browsers and unavailable evidence remain BLOCKED. Current-page observations do not
prove the original fixture or exact replay. Partial observations are preserved after cancellation.

Each analysis writes a fresh `reports/qa-<id>/` directory containing `observations.json`,
`qa-analysis.json`, `qa-analysis.md` and a `setup-test-qa-skill.md` snapshot. The panel displays records,
candidate points, new-case proposals and revisions above the collapsed original source. Previous
round analyses are included as reference data for subsequent analysis; they remain unverified.
`ai_qa_generate({id,project,analysisId,testPointId,spec})` generates a script at a new categorized
path from a registered candidate point. Exploration scripts may contain multiple related static
cases; the same exception applies to revisions backed by a registered QA analysis. Both proposal
creation and reviewed application retain syntax, categorized path and static registration checks,
reject empty scripts and skip/only. Ordinary generation still requires one case per script.
All candidate points per analysis (up to ten)
are generated automatically as drafts; up to ten captured failed scripts also receive revision drafts.
Native parser validation runs before approval. Page scripts and existing-file replacement are
rejected for new cases. Review and **应用用例修改** saves a new file; project refresh selects it
for a later run while retaining historical scopes. Existing-case revisions remain memory overlays.
New-case JavaScript errors include line/column and the parser message. A single format/structure
repair receives the exact rejected response and source as data; incomplete output is never saved as
an executable script. If repair still fails, both attempts are retained under a fresh
`reports/qa-generation-<id>/generation-failure.json` directory and linked from the failed case card.
One failed case does not cancel remaining candidates or failed-case revisions. **重试此用例**
regenerates only that case, using the retained analysis; exploration and other cases stay intact.
Run/round status messages appear in the footer, replacing the static WebView note.
The observation workflow currently supports held WebViews and read-only inspection, with no
automatic click exploration, fixture reset or exact replay.

Reset restores the round count to 1 and clears log/counters/selection, but preserves the opened
project, selected specs, certificate option, generated drafts and memory overrides. It does not stop
a browser or delete files. Clearing the report preview does not delete exported reports. Active runs/page navigation disable reset; an active AI adjustment rejects
it without discarding the task. `npm run test:rounds` uses a temporary local project and the running
desktop app to verify actual repeated execution, correlated events and stop-at-boundary behavior.

## Feedback, source-repair proposals and operation history

“反馈” accepts feedback; the separate “日志” view contains “操作日志”, “反馈记录” and
“更新日志” tabs. Each tab independently pages through retained records, newest first, 20 per page,
with first/previous/next/last navigation and refresh. Update history shows actual AI repair states,
changed file paths and validation metadata, not fabricated release notes or source/backup payloads.
Each update record opens its matching repair in the feedback view, expanded, scrolled into view and
focused, without starting a job or applying changes. Missing retained proposals report an error
rather than selecting another repair. Pending records say that source has not changed. Unsubmitted
feedback survives review navigation.
Operation history includes selected-case AI requests, model/read/finalization/repair phases,
application and cancellation. Switching tabs preserves unsubmitted feedback, and log refresh does
not depend on feedback loading. Metadata summaries are bounded and redact saved/environment credentials; source/DOM-bearing values
are omitted entirely, and passwords, full specifications, overrides and DOM are not logged.
Audit failures or five-second audit timeouts warn without rewriting/blocking the original command
result. State and exclusive backups live in
`$TTT_AI_HOME/frontend-feedback/` (default `~/.ttt/ai/frontend-feedback/`),
with private directory/file permissions. Limits are 500 feedback items, 1000 operation entries,
30 repair records and 1000 retained backup files. Logs are operational evidence, not test results.

`ai_feedback_create/list/config/run/cancel/apply/rollback/history/source_set/style_get/style_apply/style_rollback` and `ai_operation_record/list` are
public commands. Paged `ai_operation_list({page,pageSize})` returns operations with total/page/totalPages,
while legacy `{limit}` preserves its original ordering. `ai_feedback_history({kind:"feedback"|"updates",
page,pageSize})` returns masked metadata only, never source snapshots or backup manifests; invalid
parameters are rejected and out-of-range pages clamp after retention changes. A run returns a queued
record; inspect or subscribe to `ai-feedback-event` for progress.
Manual run and the enabled-by-default local 20:00 timer use the same worker. The service must be
running; there is no OS wake/background launcher. Startup checks today's due work, model/test busy
state defers execution, and a persisted daily claim prevents duplicate daily runs after restart.
Installed apps can still propose CSS changes against their bundled frontend; a selected source
workspace adds the native JavaScript/Rust/runner snapshots needed for broader repairs. Manual
processing is independent of the daily claim. Failed/cancelled/unapplied jobs retain feedback.

AI source repair reads current source and the fixed Skill, but refuses outbound processing if
known saved/environment credentials occur in them. Waiting proposals are not regenerated nightly;
explicitly selected pending feedback may be reprocessed. Production retry after an initialization
failure restarts the idempotent timer, and native subprocess restart restores current test-busy state.

Frontend and native source repair uses current snapshots from the active ttt source workspace and keeps model tools disabled. Existing whitelisted UI JavaScript/CSS, Tauri application modules, and Cypress runner modules can be proposed and manually applied with SHA256 preflight and exclusive backups. The host does not run generated code. JavaScript gets isolated syntax/static import checks; Rust remains `not-run` until the user reviews and builds the selected checkout. Tests, Cargo manifests, dependencies, credentials/settings, the local command bridge, certificate policy, runtime AI transport and other non-whitelisted files stay protected. New files and dependencies require a normal developer change.

Source and updated files are bounded by 128 KiB each and 1 MiB total, without a line-count cap
that would reject the application's existing runner and native modules. Disabled apply actions
show a reason in the proposal and on the button. Source application requires the matching selected
workspace; local CSS application checks the bundled stylesheet checksums independently of
the proposal's workspace identity or unrelated JS/Rust edits. CSS skips syntax, rule and
line-count validation, including `@import`, `url()` and escaped declarations; empty styles are allowed.
Source/storage byte budgets and original-file checksums still protect the write and rollback process.

Apply, local-style and rollback actions sit alongside each repair's title, including when the
details are collapsed. Rolled-back repairs can be applied again after confirmation, using the same
validated files and exclusive backups. Every source application still checks current source hashes,
including after a service restart; intervening edits are never overwritten. Local CSS application
also accepts rolled-back repairs and retains the current installed-version checks.

Desktop repair actions use the existing Tauri dialog plugin for native confirmation, rather than
WebView `window.confirm`. The action is locked while awaiting confirmation; cancellation never
sends an apply/rollback request. Operation results and failures appear below the matching repair,
errors expand that repair, and refresh preserves both its open state and the in-session notice.
Dialog failures restore the button for retry and are displayed in the same place.

Source readiness also compares every proposed file with its captured original. A stale proposal
names the changed whitelist files and refuses application before writing any source. Its
**按当前源码重新生成** action resubmits the associated pending feedback to the existing worker,
which captures current edits and produces a new proposal for review; it never forces the old
whole-file replacement. The same hash check runs immediately before application, so changes
after a readiness check remain protected. Reapplying a rolled-back proposal requires unchanged
original source; otherwise regenerate against the current source workspace.

Installed apps cannot replace their embedded JavaScript or Rust at runtime. The user can select a trusted source checkout; confirmed changes are written there and require a platform-native rebuild and installation. The selection is stored privately and can be cleared. Installing a source change into that checkout does not change the currently running app.

Reviewed `src/styles.css` / `src/workspace.css` proposals can also be applied as a persistent user-data CSS overlay in the installed app when their original stylesheet hashes match its bundled source. CSS receives no syntax or rule validation. The overlay does not change application files and can be rolled back. It applies only the CSS files in that proposal; any JavaScript or Rust changes still require rebuilding. A source checkout must be selected before generating proposals so Rust and runner snapshots are available.

CSS-only records display **样式无需验证**. Historical errors mentioning `<=500 lines` came
from older AI modules; they remain historical failures. The Node service keeps modules loaded
for its lifetime, so frontend refresh alone cannot update it. Fully restart the source desktop
app after changing AI modules, or rebuild and install the complete platform package.

## Versioned configuration packages and declarative plugins

The settings page imports local `ttt.config-package` schema-1 JSON. Preview returns a bounded
in-memory review ID, SHA256, exact contents and the prior package/diff. Only explicit confirmation
activates that stored snapshot. Changing provider/base URL needs a separate credential-routing
acknowledgment. Same id/version cannot be overwritten by different content; old versions must be
reviewed again before activation. Plugin toggles, disable and stepwise rollback retain up to 20 prior
states, including the initial default. Test/model busy states reject settings and package mutations.
The settings form is locked throughout package changes and settings refresh.

Packages add only allowlisted non-sensitive settings, declared Skill files, and prompt/generation-rule
data. Enabled plugins append the same kinds of data in declaration order. They do not execute JS,
load Pi extensions, grant model tools or bypass runner parsing, source approvals or assertions.
The immutable system boundary remains authoritative. Unlisted on-disk Skill files are not discovered.
Base settings/keys/private paths remain intact; package overrides are shown as disabled fields.
Exports omit API Key/path fields and reject known credentials even when JSON escaping is required.
Author-supplied private text still needs manual review before sharing. Export preserves package
content, not local plugin-toggle history. No active package exports only safe base-setting fields.

Records live under `$TTT_AI_HOME/config-packages/`, with private permissions, symlink guards,
SHA256 record checks, at most 100 valid versions, a 1 MiB package limit and bounded context/Skills.
Invalid active records stop loading and show a warning; explicit disable can restore base settings.
These are integrity checks, not publisher signatures or a plugin market/automatic app updater.
The current source must be rebuilt to add this entry to an installed app.

Public commands are `ai_config_package_list`, `ai_config_package_preview({path})`,
`ai_config_package_review({id,version})`, `ai_config_package_install({reviewId,sha256,allowCredentialRouting})`,
`ai_config_package_disable`, `ai_config_package_rollback`, `ai_config_plugin_toggle({pluginId,enabled})`
and `ai_config_package_export`. Desktop calls go through the allowlisted
`ai_config_package_command` Tauri bridge. See [CONFIG_PACKAGES.md](../CONFIG_PACKAGES.md) and
[team-smoke.json](../examples/config-packages/team-smoke.json) for the complete authoring contract.

## Development builds without staged installation resources

`resource path ../target/app-runtime doesn't exist` means the default Tauri configuration
is trying to collect packaged resources before they have been prepared. This generated directory
is ignored by Git and disappears when `target` is cleaned. Direct Cargo commands do not run
Tauri's `beforeBuildCommand`; `tauri dev` does not run the release preparation hook either.
Building the Vite frontend alone does not create Node/runtime staging.

Use these checked-in development entrypoints from the repository root:

```sh
npm run check:rust
npm run test:rust
npm run dev:desktop
```

`src-tauri/tauri.dev.conf.json` changes only `bundle.resources` to an empty list. Debug runtime
lookup already uses source files and Node from PATH, so debug/tests do not need bundled Node
copies or installation resources. `scripts/rust-dev.mjs` merges this resource
setting into the child Cargo environment, preserving other trusted `TAURI_CONFIG` overrides
and leaving the parent environment unchanged. It rejects release/custom-profile invocations.
The desktop entry starts the normal frontend development server and desktop app; check/test
do not launch the interactive desktop UI.

For direct Cargo on macOS/Linux, the equivalent one-command debug override is:

```sh
TAURI_CONFIG='{"bundle":{"resources":[]}}' cargo check --locked -p ttt
TAURI_CONFIG='{"bundle":{"resources":[]}}' cargo test --locked -p ttt --lib -- --test-threads=1
```

Use `npm run build:dmg` (Apple Silicon macOS) or `npm run build:windows` (native Windows x64)
for installation packages. Their preparation hooks still build and verify the full
`target/app-runtime`, including platform-specific Node and production dependencies.
Do not pass the development resource override to release packaging, create an empty staging
folder, or ship a standalone binary without its runtime. Preparing installation resources is
unnecessary for ordinary debug/check/test.

## Settings and authentication

Settings live in `$TTT_AI_HOME/settings.json`, defaulting to
`~/.ttt/ai/settings.json`; backups live below the same directory. Settings
writes use mode 0600 and atomic rename. The API never returns the stored `apiKey`.
Fields are `provider`, `model`, `baseUrl`, `apiKey`, `skillPaths` (absolute path array),
`maxOutputTokens` (compatible models, safe integer >=256 with no business maximum, default 16384),
`requestTimeoutSeconds` (safe integer >=30 with no business maximum, default 300), `maxTokensField`
(`auto`, `max_tokens`, `max_completion_tokens`), and
`projectsDirectory` (default `~/.ttt/projects`). The settings page supports a directory
picker; each batch can override the destination at review time.
An omitted or blank API key preserves the saved key; set `clearApiKey: true` to remove it.
Auto token-field compatibility follows the installed Pi provider/URL detection; explicitly select
`max_tokens` or `max_completion_tokens` if a gateway requires it. A small live check of the currently
configured endpoint accepted both fields; ignored token parameters are therefore a conditional risk,
not a confirmed cause for that endpoint. Compatible endpoints use an unknown context window rather than the previous fabricated
128000-token window, so the configured output allowance is sent without that SDK clamp.
SDK's short idle timeout is disabled; host cancellation remains enabled and provider retry
is explicitly disabled. Safe-integer validation prevents numeric precision loss, not a
model-specific quota. Actual output can still be lower or the request rejected due to
provider caps, reasoning usage, true model context limits or network/transport constraints.
The existing proposal file/content-size and read-tool safety limits are unchanged. A `length` ending is validated
before rejection: complete JSON receives a visible coverage warning, incomplete JSON gets at most
one same-session/tool-disabled recovery under the same timeout/cancellation. There is no unchecked
splicing or acceptance of unfinished code. Spec originals are captured by the host; model replies
may omit `original`, but a supplied original must still match the snapshot exactly.
The debug host launches `node` from PATH. The installed macOS app launches its bundled Node 22
and resources relative to `Contents/Resources/runtime`, independent of the build checkout and shell
PATH. SDK runtime requires Node >=22.19.0; the packaging scripts pin the supported Node 22.x family.
`TTT_NODE` can override the absolute Node executable for diagnosis.
The `TTT_*` namespace takes precedence over legacy `CYPRESS_TAURI_*` overrides.
Fresh installs use `~/.ttt`; an existing `~/.cypress-tauri/ai` data directory remains in use
when `~/.ttt/ai` does not exist, so settings, credentials and history are not lost.
Saved projects accept both `.ttt-project.json` and the legacy batch manifest; new projects
write only the ttt manifest. Official Cypress config/spec paths and `window.Cypress` remain
unchanged for interoperability.
The GUI gives the Pi child its own stdin/stdout/stderr pipes, so it does not rely on inherited
console handles. Stderr is drained concurrently using an 8 KiB in-memory classification window;
only allowlisted error codes, startup/running phase and exit status reach the UI, not raw SDK
error payloads. Initialization failure cleans up the child; failed requests are not replayed.

For a repeatable startup diagnosis without model requests or user credentials, run
`npm run diagnose:ai` (staged bundled runtime), add `-- --runtime "<installed runtime directory>"`
for the actual installed resources, or `-- --source` for development. The shareable JSON contains
Node version, source identity and held-open protocol results, not settings or raw stdout/stderr.
The host passes `ai/service.mjs` relative to its resource working directory, not an absolute
Windows namespace path as the Node CLI main entry. This preserves resource identity while avoiding
the absolute entry form that repeatedly failed in the user's Windows diagnostics. The diagnostic
runs the same relative entry with the ordinary resource-directory cwd used by runtime preparation,
then retains ordinary and raw-namespace absolute forms as controls. Each launch records elapsed/
first-reply time, with a bounded 30-second first-start allowance and no automatic retry. A failing
raw namespace control remains visible; it is not hidden or required to become supported by Node.
An isolated success does not prove the current GUI uses the same resources or user profile, and an
old EXE still requires rebuilding.

With `baseUrl`, an OpenAI Chat Completions compatible provider is registered via
`pi-ai.createProvider` and the coding SDK's `ModelRuntime`. `model` is then required.
A saved key wins, then existing Pi credentials for the provider or
`TTT_AI_API_KEY` / `OPENAI_API_KEY`. A keyless compatible server receives the
non-secret placeholder token `ttt-keyless` required by the OpenAI client.
Without `baseUrl`, the standard Pi model catalog, auth file/OAuth and environment auth
are used, with saved provider/model overrides or Pi's default selection. No login UI
or credential copying is performed by this service.

Skills are discovered recursively in project `.agents/skills`, `.pi/skills`, `skills`,
root `SKILL.md`, configured `skillPaths` (directory or `SKILL.md`), and the runner's bundled
`.agents/skills`. Generation defaults to the bundled `test-case-design`, composed with the
selected source adapters listed above. `setup-test-qa` belongs after test rounds and is excluded from
the generation selector. The code Skill's `reference.md`, Node XMind helper and standalone
delivery guidance (`artifacts.md`) remain available.
The case-adjustment drawer has no Skill selector; source-based updates on the generation page
compose the corresponding design Skills.
Skill instructions
are included explicitly; arbitrary project extensions, packages and shell tools are not
loaded. Agents can only use `project_read` and `project_list`, confined to the project
and composed Skill directories. `pi-agent-core` enforces the tool allowlist, 32-call limit and
200000-character cumulative read allowance. If the read-call limit ends
a turn on tool calls, the controller disables further tools and requests a final proposal
from the same selected model, while instructing it not to invent missing evidence.

There can be at most four active jobs, each with an independent in-memory SDK session.
A job uses the configured request deadline (default 300 seconds); cancellation works during SDK startup and streaming.
Only 100 proposals are retained in memory; restarting the service discards unapplied
proposals. Diagnostics use stderr, while stdout is exclusively the protocol. No API keys
or generated files are needed to run the tests:

```sh
node --test ai/*.test.mjs src/tests/*.test.mjs
```

The tests include a real three-package SDK session against a local fake SSE endpoint,
plus mock sessions for cancellation/concurrency, stale-source and path protection,
backup writes, secret handling, discovery and protocol behavior.

For the full desktop bridge + WebView smoke check, build the debug binary, start Vite
on port 14720, close other ttt instances so port 14721 is free, then run
`npm run test:desktop` from a macOS desktop session. This check launches its own app,
uses a temporary project/settings directory and local model endpoint, verifies
pause/context/adjust/parser, incremental memory overlays without source writes, restoration,
generation backup/apply, page script/resume/rerun, plus independent
link probing before any test session, batch generation in both modes, invalid-batch blocking,
project saving/loading and a passing run of the saved specs, then
closes only the process it launched and removes its temporary files.

## Windows EXE

Windows packaging follows the native Windows/NSIS approach from the referenced llens project,
not its frontend framework or automatic release logic. On Windows x64 with Rust/MSVC Build Tools,
Windows SDK and official Node 22, run `npm ci`, `npm run build:windows`,
then `npm run test:windows`. The platform config builds a current-user Chinese/English NSIS EXE,
bundling Windows Node, npm CLI, document/rendering modules and SDK resources under `runtime/`. WebView2's embedded bootstrapper
may require network access on first installation. Windows code signing is not configured.

Before launching Tauri, `build:windows` checks required package versions against the lockfile,
including development tools. Missing or mismatched packages trigger one
`npm ci --include=dev --include=optional --install-strategy=hoisted` using the launching Node/npm,
followed by another check. Complete installations skip this step. Dependency synchronization may
need network access; npm errors stop the build with its output preserved. The check does not rewrite
the lockfile and rejects mismatched package declarations before installation.

The WebView2 evaluation path preserves JSON values and reports exceptions explicitly; document-created
route scripts replace only the runner's owned script. Windows browser discovery uses Program Files
and LOCALAPPDATA, and owned browser processes use `taskkill /T`. Packaged resources use USERPROFILE,
node.exe; installed apps can persist safe stylesheet overlays and can apply reviewed
source proposals to a selected ttt checkout; JavaScript/Rust changes still require a rebuild. Windows WebView certificate
bypass is explicitly unsupported rather than silently accepted. Private-directory access inherits
the Windows user directory's NTFS ACL; avoid shared locations.

`.github/workflows/windows.yml` is manual-only and read-only with no push/tag/release trigger.
It must be committed/pushed with explicit user approval before GitHub can run it. Upload occurs only
after native smoke validation passes. A Linux/LLVM `cargo check` of the Windows target has passed,
but no Windows EXE link/install/runtime verification has run locally. See [WINDOWS_BUILD.md](../WINDOWS_BUILD.md).

## macOS DMG

On Apple Silicon macOS with Node 22, Rust and installed npm dependencies, run
`npm run build:dmg`. It builds the release `.app`, then uses system `hdiutil` to create and verify
a compressed DMG without Finder/AppleScript automation. The resource-preparation step copies only production npm packages, the
current frontend/AI sources, trusted Skills and the Kitchen example, plus the official Node
runtime, npm CLI and the platform-specific resvg module. No Python runtime is needed. It retains third-party license
files and emits `RUNTIME-MANIFEST.json`; no user settings, credentials, feedback or logs are
included. Build outputs are ignored under `target/release/bundle/`.

The DMG contains `ttt.app` and an Applications shortcut. Drag the application to
Applications before launching. This build is arm64, macOS 12+, locally ad-hoc signed and not
notarized; it does not use a corporate certificate or upload to Apple. Gatekeeper acceptance
and Intel Macs are not validated. AI endpoints/credentials must be configured separately;
Chrome/Firefox remain external tools if selected. Missing official Cypress can be installed from the runner using the bundled Node and npm CLI.

Installed examples are copied to `~/.ttt/examples/kitchen` only when missing; existing
projects are not overwritten. Feedback persistence, daily proposals and diff review remain
available, but installed app source application/rollback is explicitly disabled: changing
bundle source cannot update the embedded frontend and would invalidate its signature. Apply
reviewed fixes in the development checkout and rebuild instead.

For DMG integration verification, close the running test tool after verifying process ownership
and run `npm run test:dmg`. It mounts the image read-only, verifies its Applications shortcut and
signature, copies the app to a temporary installation location, then runs the shared integration
check via `TTT_TEST_BINARY`. The app uses temporary HOME/settings, system-only PATH,
no Node/Python overrides, a real Pi SDK against local mock SSE, native WebView and actual
PNG/XMind/report output. The external-browser CLI check retains the real macOS HOME required
by legacy Chrome helpers, while AI settings remain isolated. It does not claim a real remote
business regression.

Page changes currently target the system WebView;
Chrome and Firefox can run specifications but do not support page snapshots or
AI page script application through this integration.
