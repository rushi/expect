# expect-cli

## 0.1.9

### Changed

- Cut idle time between browser test steps: wait for the element the next step needs instead of `networkidle`, default Playwright timeouts of 10s per action and 30s per navigation, overlay cursor pre-pass capped at 250ms (was 1s), and a default plan of 375x812 and 1280x800 with tablet and WebKit only when needed, in [#10](https://github.com/rushi/expect/pull/10).
- Upgrade `claude-agent-acp` and the ACP SDK to 2.x, bump the MCP SDK peer to `^1.32.3` and `zod` to `^4.6.7`, and require Node `>=22`, in [#9](https://github.com/rushi/expect/pull/9).
- Point installs, the update check, and docs at `@rushiv/expect-cli`, and drop the startup ping, in [#10](https://github.com/rushi/expect/pull/10).

### Fixed

- Keep results for steps the agent never announced with `STEP_START`, and report `failed` when the agent's `RUN_COMPLETED` says `failed` (including runs with no executed steps), in [#10](https://github.com/rushi/expect/pull/10).

### Added

- Log `durationMs` and `idleBeforeCallMs` for each MCP tool call to `.expect/logs.md`, in [#10](https://github.com/rushi/expect/pull/10).

**Full Changelog**: https://github.com/rushi/expect/compare/@rushiv/expect-cli@0.1.8...@rushiv/expect-cli@0.1.9

## 0.1.8

### Fixed

- Keep the agent overlay out of `playwright` tool screenshots and `accessibility_audit` results, and cap the cursor pre-pass that could delay a `playwright` call by about 60s, in [#8](https://github.com/rushi/expect/pull/8).

### Documentation

- Document that `globalThis` values persist across `playwright` calls, plus a baseline screenshot diff recipe, in [#8](https://github.com/rushi/expect/pull/8).

**Full Changelog**: https://github.com/rushi/expect/compare/@rushiv/expect-cli@0.1.7...@rushiv/expect-cli@0.1.8

## 0.1.7

### Fixed

- Remove the `ink-link` runtime dependency in [#1](https://github.com/rushi/expect/pull/1).
- Harden browser daemon recovery and the MCP tool lifecycle in [#3](https://github.com/rushi/expect/pull/3).
- Own recording processes and preserve video artifacts in [#2](https://github.com/rushi/expect/pull/2).

**Full Changelog**: https://github.com/rushi/expect/compare/@rushiv/expect-cli@0.1.6...@rushiv/expect-cli@0.1.7

## 0.1.6

### Fixed

- Terminate MCP and Chrome processes cleanly.
- Dispose browser sessions according to their ownership.
- Isolate ACP stream session lifecycles.
- Coordinate browser daemon startup ownership.
- Allow natural exits after cleanup.

**Full Changelog**: https://github.com/rushi/expect/compare/@rushiv/expect-cli@0.1.5...@rushiv/expect-cli@0.1.6

## 0.1.5

### Fixed

- Fetch and install skills from `rushi/expect`, and restore `SKILL.md`.

**Full Changelog**: https://github.com/rushi/expect/compare/@rushiv/expect-cli@0.1.4...@rushiv/expect-cli@0.1.5

## 0.1.4

### Changed

- Publish the CLI as `@rushiv/expect-cli` from the `rushi/expect` fork.

**Full Changelog**: https://github.com/rushi/expect/compare/expect-cli@0.0.26...@rushiv/expect-cli@0.1.4

## 0.1.3

### Patch Changes

- 26910fd: Pin @effect/platform-node-shared to exact version to fix ERR_MODULE_NOT_FOUND when installing via npx

## 0.1.2

### Patch Changes

- 80a2041: fix codex timeouts with mcp

## 0.1.1

### Patch Changes

- e41317d: fix mcp tests

## 0.1.0

### Minor Changes

- 389fa02: mcp

## 0.0.26

### Patch Changes

- 69486bb: Add canary releases and publishing guide improvements

## 0.0.25

### Patch Changes

- a8e0b46: Add automated release workflow with changesets, GitHub App bot, and npm Trusted Publishing

## 0.0.24

### Patch Changes

- fix

## 0.0.23

### Patch Changes

- fix

## 0.0.22

### Patch Changes

- fix

## 0.0.21

### Patch Changes

- fix

## 0.0.20

### Patch Changes

- lots of agent improvements

## 0.0.19

### Patch Changes

- fix

## 0.0.18

### Patch Changes

- fix

## 0.0.17

### Patch Changes

- fix

## 0.0.16

### Patch Changes

- fix

## 0.0.15

### Patch Changes

- fix

## 0.0.14

### Patch Changes

- fix

## 0.0.13

### Patch Changes

- fix

## 0.0.12

### Patch Changes

- fix

## 0.0.11

### Patch Changes

- fix

## 0.0.10

### Patch Changes

- fix

## 0.0.9

### Patch Changes

- email -> machine id & NO_TELEMETRY

## 0.0.8

### Patch Changes

- fix

## 0.0.7

### Patch Changes

- fix

## 0.0.6

### Patch Changes

- fix

## 0.0.5

### Patch Changes

- fix

## 0.0.4

### Patch Changes

- updoot

## 0.0.3

### Patch Changes

- fix deps

## 0.0.2

### Patch Changes

- more cleanup

## 0.0.1

### Patch Changes

- first version!
- Updated dependencies
  - @expect/shared@0.0.1
  - @expect/supervisor@0.0.1
