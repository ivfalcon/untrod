# Engineering Standards

Distilled design, TypeScript, runtime, error-handling, and readability rules for `untrod`.

## Deep Modules, Seams & Composition

- **Design deep modules**: hide substantial behaviour behind a small **interface** placed at a clean **seam**, maximizing **leverage** for callers and **locality** for maintainers. Use the exact vocabulary: _module_, _interface_, _implementation_, _depth_, _seam_, _adapter_, _leverage_, _locality_.
- **Earn every seam and public surface**: introduce a seam when at least two concrete **adapters** vary across it (e.g. beacon transport vs. custom callback / in-memory test adapter). Add public methods, options, or concepts only when callers cannot express the goal without them.
- **Separate pure logic from setup and wiring**: keep AST analysis, fingerprinting, bitset math, and SQL queries independent from composition roots that wire bundler hooks, browser globals, or HTTP routes.
- **Show real dependencies**: wire only genuinely shared dependencies at composition roots; keep internal helpers inside their owning module (injectable via optional `options` for tests when needed).
- **Direct imports over barrels**: import internal modules directly by file path; reserve package entry points (`index.ts`, bundler/runtime subpath entries) for public composition roots rather than internal re-export barrels.
- **`.ts` import extensions**: write relative imports with their source extension (`import { recordHit } from './bitset.ts'`).
- **Co-locate tests**: place unit tests next to their module (`instrument.ts` → `instrument.test.ts`).

## Design Principles

- **Narrow inputs**: pass each unit only the domain values it strictly needs (e.g. `(code, filePath, options)`, never a full bundler plugin context or HTTP `Request`).
- **Responsibility where the concept lives**: keep one job per function. Separate serialization/formatting from validation, keep state mutations out of transport/read functions, and check preconditions inside the unit itself.
- **One flow, not per-case branches**: normalize input variation once up front (e.g. AST node shapes or bundler options), then run one shared flow instead of branching per case throughout. Ensure new early branches claim only their new inputs so existing inputs still reach their handler.
- **Single source of truth**: derive facts, defaults, schemas, and types from one authoritative owner instead of redeclaring fields or mirroring state with parallel flags (`hasManifest` + `manifest`). Call the canonical operation directly rather than repeating its steps inline.
- **Explicit target over implicit state**: pass the target (`manifestId`, `filePath`, `store`) explicitly on each call rather than tracking an implicit `current` or `active` target.
- **Honest interface shapes**: match every signature, property, and return type to real behaviour (lazy vs. eager, property vs. getter). Return discriminated results (`{ ok: true, value } | { ok: false, reason }`) rather than conflating success with fallback.
- **Selective settings cover "all"**: when an option selects items (files, probe kinds, tenants), support an explicit value for "all" (such as `true`) that includes future items, and keep an empty array (`[]`) distinct from "all".
- **Gate only on conditions that matter**: run harmless actions unconditionally and return early when there is nothing to act on.
- **Platform first**: prefer Web, Node, and language built-ins (`URL`, `URLSearchParams`, `EventTarget`, `AbortSignal.timeout`, `TextEncoder`, `crypto.subtle` / `node:crypto`, `node:sqlite`) over hand-rolled equivalents. When standing in for a standard API, mirror its exact calls without adding custom members.

## Performance, Async & Lifecycle

- **Weigh injected runtime bytes**: treat every byte injected into instrumented user bundles as scarce. Keep the runtime module zero-dependency, avoid per-line counters inside hot loops, and verify minified runtime size whenever runtime code changes.
- **Hoist loop-invariant work**: compute values shared across AST traversals, batch flushes, or query loops once before the loop.
- **Parallel independent work**: run independent async operations with `Promise.all` instead of sequential `await` chains, and state why in code when independence is non-obvious.
- **Store stateful wrappers once**: create `debounce(fn, delayMs)` or `throttle` instances once outside event handlers and invoke the returned function.
- **Signals over polling**: wait for readiness, flush, or lifecycle signals (with explicit timeouts) instead of `setInterval` polling loops; read mutable environment state via a live getter at use time rather than capturing a stale snapshot up front.
- **Symmetric ownership and teardown**: owners tear down the resources they create, undoing every listener, timer, or handle in its matching teardown phase and settling pending promises on cancel/close so callers never hang.

## Types, Validation, Errors & Security

- **Types carry the contract**: infer types from values (`as const`), use `satisfies` without inner `as` casts, prefer built-in utility types (`NonNullable`, `Pick`), declare explicit return types on module interfaces, and use `asserts` guards for narrowed state.
- **Safe runtime checks**: check usable numbers with `Number.isFinite(value)` (since `typeof NaN === 'number'`), and guard objects with `value !== null && typeof value === 'object'`.
- **Clean strings before cutting**: normalize external strings before slicing (`raw.trim().slice(0, maxLen)`).
- **Guard browser storage and globals**: wrap `localStorage` / `sessionStorage` or restricted browser APIs (`navigator.sendBeacon`) in guarded `safe…` helpers that handle restricted contexts cleanly.
- **Validate harmful input whole**: skip allowlists for harmless metadata; when untrusted input (collector HTTP payloads, manifest files) is malformed or out of bounds, reject the whole payload explicitly rather than silently dropping corrupt entries.
- **Unknown fails the gate**: when data required for a decision (such as deleting/marking a branch cold) is missing or unknown, fail the check rather than reporting a false positive. Keep `|| default` where values are produced, outside `if` conditions.
- **Secrets from environment**: read collector auth keys strictly from environment variables, document them in `.env.example`, and fail fast with a clear message when required.

## Naming, Readability & Docs

- **Name intent, not mechanics**: use `parse…` for raw-to-typed parsing, `safe…` / `try…` for guarded calls, and domain predicates (`isColdBranch()`, `hasProductiveOutcome()`) over raw field checks.
- **Derive `const` values over mutable flags**: compute booleans and normalized values directly from expressions or single-pass inputs instead of introducing mutable `let` flags when a direct derivation is just as clear.
- **kebab-case file names**: name every source and test file in lowercase kebab-case (`branch-hash.ts`, `branch-hash.test.ts`) so imports resolve identically on case-insensitive (macOS) and case-sensitive (Linux CI) filesystems.
- **Precise, unit-explicit names**: choose terms that cannot collide with neighboring concepts, and include units on numeric measures (`flushIntervalMs`, `maxPayloadBytes`, `windowDays`).
- **Established option & test naming**: name option bags `options` (`createCollector(options)`), plain test data with a `…Fixture` suffix (`manifestFixture`), and test doubles with a `…Mock` suffix (`transportMock`).
- **Concise JSDoc on public exports**: document exported functions, options, and types with brief JSDoc covering only contracts the type signature cannot express (indexing base, units, defaults, thrown errors vs. result objects). Skip redundant `@param`/`@returns` type annotations and internal helper JSDoc.
- **Comments explain why**: write concise comments only for non-obvious invariants, edge cases, or defensive guards. When an explanation feels puzzling, simplify the behaviour instead.
- **Zero leftovers**: remove unused constants, superseded shims, and orphaned tests in the same change that obsoletes them.
- **Exact docs**: state precisely what the current code does in the code's exact terms, linking concepts to the abstractions behind them.
- **Human-friendly docs**: structure user documentation by Diátaxis role (how-to guides, conceptual explanations, factual reference), lead with why before how, write in active peer-level English without hype or filler, keep sections scannable and concise, and verify every snippet and command against the real build.
