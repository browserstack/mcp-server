# Component tests

These tests answer one question: is each tool registered, validated and wired the way an AI client calls it?

They are component tests, not end-to-end tests. The server runs for real, but MSW stands in for every BrowserStack API, so no BrowserStack host or device is called. They do not test BrowserStack infra.

```text
 MCP Client ◄── InMemoryTransport ──► BrowserStackMcpServer (real code)
                                              │
                                     MSW (axios + fetch)
                                     unknown URL = FAIL
 profiles: local-US, remote-US  ·  region rows: EU, UK, AU, IN accounts
```

Run it with `npm run test:component`. It needs no network and no credentials. Type-check the tests with `npm run typecheck:component`: the repo `tsconfig.json` covers only `src`, and Vitest does not check types.

## Files

| File                                   | What it does                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `tools.component.test.ts`              | Runs every case row in both profiles, and the region rows on an EU, a UK, an AU and an IN account.      |
| `registry-local.component.test.ts`     | `invokeCapability` for a capability this server runs itself (false-positive memory).                    |
| `meta.component.test.ts`               | Reports each tool in `tools/list` that has no row for a kind. Writes `reports/component-coverage.json`. |
| `schema-portability.component.test.ts` | Checks that each tool schema is portable to common AI clients.                                          |
| `cases/<group>.ts`                     | One `ToolSpec` for each tool.                                                                           |
| `harness/`                             | Server start, MSW, case expansion and the runner.                                                       |

The annotations audit is a unit test: `tests/tools/annotations-audit.test.ts`.

## Kinds

| Kind           | Mock             | Expect                                                                                                              | Default               |
| -------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `happy`        | 200              | Result OK. Remote text inside the untrusted markers.                                                                | none, write it        |
| `bad-input`    | none             | Validation error. No HTTP call.                                                                                     | built from the schema |
| `auth`         | 401 on every URL | Clear error: a credential hint or the 401 status. The mocked body has no auth word, so an echo of it does not pass. | yes                   |
| `server-error` | 500 on every URL | Clear error. No stack trace.                                                                                        | yes                   |
| `region`       | the happy mocks  | Every call goes to a host of the account's region.                                                                  | none, write it        |

If a kind does not apply, set it to `"n/a: <reason>"`. Every row also checks that the access key and the Basic auth value (`base64(user:key)`) are not in the text. It also checks that no URL was left without a mock. The key is random for each run.

## Add a tool

1. Add a `ToolSpec` to the file of its group in `cases/`. Write the URL patterns so that they match the hosts of every region (US, EU, UK, IN, AU). The rows use `EU_HOST`; the UK, AU and IN runs replace it with the hosts that `src/lib/regional-host.ts` gives that region.
2. Run `npx vitest run --project component` and `npm run typecheck:component`.
3. Make sure the meta report shows no gap for the tool.

If a row fails because of a behaviour in `src`, do not weaken the case:

- **Accepted bug** (the owners confirmed it and there is a ticket): add the kind to `bugs` as `"<ticket>: <what is wrong>"`. The row runs as a normal test and fails until the bug is fixed. The test title names the ticket.
- **Not decided yet**: add the kind to `knownIssues` with a `reason` and the `symptom` (the problem text the behaviour gives). The row passes only while it fails with that symptom. It turns red when the behaviour changes. Move it to `bugs` when the owners accept it, or change the row's expectation if they say it is intended.

Open bugs are in Epic PMAA-485.

```typescript
{
  tool: "listTestCases",
  args: { project_identifier: "PR-1" },
  http: [TM_PROBE, { method: "GET", url: tm("/api/v2/projects/PR-1/test-cases"), body: { … } }],
  happy: { isError: false, untrusted: ["Remote title 7c1"] },
  region: { hosts: [EU_HOST] },
}
```

## Rollout

```text
 PR 1 harness + meta → PR 2–3 tool cases, META_BLOCKS = true → PR 4 registry flow × 7 · fake timers
```
