# Testing Standards (Vitest)

Rules for writing high-signal, maintainable tests in `untrod`.

## Process

- Build modules **test-first (`red-green-refactor`)**: write a failing test for a realistic scenario at the module's public **interface**, make it pass with minimal clean code, then refactor for depth and clarity.
- Co-locate test files next to their module (`instrument.ts` → `instrument.test.ts`).
- **The interface is the test surface**: exercise modules through the same seam callers use. When a test wants to reach past the interface into private helpers or internal state, reshape the module's interface instead.

## Test Design Rules

- **Real scenarios matching the name**: structure suites as `describe('<subject>')` → `describe('when …')` (with nested `describe('and …')` for additional conditions) → `test('should …')`. A test's blocks, title, and setup must agree on one realistic situation the module actually handles, using realistic, distinguishable values (avoid reusing `'123'` or `'foo'` across unrelated meanings). A real bug in the unit must make the test fail.
- **Assert observable outcomes**: verify returned AST code/maps, recorded probe bitsets, persisted query results, or HTTP responses rather than internal helper calls or type-enforced property counts. For AST instrumentation, execute the transformed code in tests to prove runtime semantics and hit recording stay intact.
- **Derive expectations from visible input**: build inputs visibly inside the test and derive expectations from them directly instead of comparing against opaque, distant `expected…` snapshots or hand-encoded literals (derive encoded inputs from readable values or explain non-constructible literals in a one-line comment).
- **Prefer whole-outcome assertions**: assert the full observable result in one declarative check (e.g. an exact list or set of matching items) rather than repeating per-index boolean assertions that obscure intent and risk missing unchecked cases.
- **Declarative spies over mutable flags**: assert calls with `toHaveBeenCalledWith` / `expect.objectContaining` (not `.mock.calls`), and toggle one-off spy behaviour with `vi.fn()` + `mockImplementationOnce` instead of mutable `let` toggle flags.
- **One shared setup, explicit per-test overrides**: define shared setup once (via a factory taking `options`) and override only what each test varies, stating the value under test explicitly.
- **Simplify the code under test**: when a test requires convoluted setup, extraction helpers, or explanatory prose, treat that as design feedback and simplify the unit's interface.
- **Skip transient values**: keep tests decoupled from temporary literals or unconfirmed format details that are on their way out.
- **Verify async completeness and teardown**: control joined promises explicitly when testing `Promise.all`, flush scheduling, or collector shutdown, and assert that pending promises settle cleanly on cancel/teardown.

## Naming Conventions

- Plain test data: `…Fixture` suffix (`sourceFixture`, `manifestFixture`).
- Test doubles / spies: `…Mock` suffix (`transportMock`, `clockMock`) — or name by role when clearer (`recordedFlushes`).
- Factory option bags: `options` (`createManifestFixture(options)`).
