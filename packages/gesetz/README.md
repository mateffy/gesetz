# Gesetz

> **Gesetz** (German for "laws") — a unified code-quality gate that lets you write your own project rules as easily as writing a config file.

[View the full documentation on GitHub](https://github.com/mateffy/gesetz)

## Why Gesetz exists

Every codebase has conventions that no generic linter knows about:

- *"Every module in `src/` must have a `README.md`"*
- *"No file should exceed 400 lines"*
- *"No one should import from `src/legacy/` — we're migrating away"*
- *"Every API endpoint file needs a sibling `.test.ts`"*
- *"Console logs left in production code break our log pipeline"*
- *"Feature A must not import internals from Feature B"*

ESLint, PHPStan, and Vitest are excellent at what they do. But they don't know *your* architecture. Gesetz bridges that gap: **you write project-specific rules in plain TypeScript, and Gesetz runs them alongside your existing tools in a single, scored report.**

**Gesetz does not replace your linters.** It wraps them. You still run ESLint, Vitest, PHPStan — but their output and your custom rules all feed into one unified `Violation` format, one category score, one CLI. Because the rule engine is language-agnostic, the same `gesetz check` covers your TypeScript frontend, your PHP backend, and whatever else lives in the repo.

| Category | What it measures |
|---|---|
| **strictness** | Type safety, `any`, `as`, non-null assertions, floating promises |
| **structure** | Code shape: file/function size, nesting, magic numbers, empty catch blocks |
| **organization** | Monorepo health: cycles, layer violations, import discipline, file pairing |
| **cleanup** | Dead code, AI residue: console logs, trivial comments, debugging files |
| **security** | Secrets, SQL injection, unsafe innerHTML, hardcoded tokens |

Categories are extensible — `category` is just a string, so you can define your own (e.g. `category: 'api-conventions'` or `category: 'react'`).

The goal is simple: **one command, one score, one decision.** Pass or fail.

## Quick start

### 1. Install Gesetz and the adapters you need

```bash
# Core + CLI (lightweight — no heavy deps)
bun add -d gesetz

# Adapters for your stack (install only what you use)
bun add -d @gesetz/eslint @gesetz/vitest @gesetz/typescript
```

**gesetz provides itself to your config.** A config's imports of `gesetz` and `@gesetz/core` resolve
to the gesetz that loads it, and so does every adapter's own `@gesetz/core`: one core, the
running one. Run on its own, gesetz finds the `@gesetz/*` adapters a config imports in the
project, which installs them; one it lacks fails with the package and the command that adds it:

```
gesetz.config.ts uses @gesetz/command, which isn't installed in this project: add it with bun add -D @gesetz/command
```

**A host provides every gesetz package.** A tool that runs gesetz for a project (fabrik does)
depends on the adapters itself and names the folder whose `package.json` lists them in
`GESETZ_PACKAGES_FROM`. Then `gesetz` and every `@gesetz/*` import, of the config and of every
adapter it loads, resolves to the host's copy, whatever the project has installed: a project
installs nothing of gesetz, not even an adapter, and an older adapter in its `node_modules` is not
used. A `@gesetz/*` package the host does not have fails with
`gesetz.config.ts uses @gesetz/x, which the gesetz running it (<folder>) does not provide`. A
config's other imports (its own helpers, a library) still resolve from the project.

**The tools an adapter runs are the project's**, wherever the adapter comes from: an adapter
checks the project with the project's own tool, found from the folder it runs in (the project
root, or its `cwd` option), never beside the adapter. An explicit `bin` option always wins.

| Adapter | The tool it runs |
| --- | --- |
| `@gesetz/vitest` | `node_modules/.bin/vitest` |
| `@gesetz/oxlint`, `@gesetz/oxfmt`, `@gesetz/prettier` | `node_modules/.bin/<tool>`, else `<tool>` on `PATH` |
| `@gesetz/storybook` | `node_modules/.bin/test-storybook`, else on `PATH` |
| `@gesetz/bun-test` | `node_modules/.bin/bun`, else `bun` on `PATH` |
| `@gesetz/tsc` | `tsc` on `PATH` (`bin` for `vue-tsc` or a local one) |
| `@gesetz/eslint` | the project's `eslint` package, resolved from the folder it runs in |
| `@gesetz/phpunit`, `@gesetz/pest`, `@gesetz/phpstan` | `vendor/bin/<tool>` |
| `@gesetz/command` | the command line, by `/bin/sh` in the project, with its `PATH` |

The parsers some adapters read code with (`@gesetz/typescript`'s, `@gesetz/php`'s) are part of
the adapter, not a tool of the project.

### 2. Initialize a config

```bash
gesetz init
```

This creates a `gesetz.config.ts` at your project root. In a TTY it runs an interactive wizard; in CI or agent mode it auto-detects your framework and installed tools.

### 3. Run checks

```bash
gesetz check
```

Output (TTY):

```
┌─────────────┬───────┬────────┬─────────┬─────────┐
│ Category    │ Score │ Errors │ Warns   │ Infos   │
├─────────────┼───────┼────────┼─────────┼─────────┤
│ strictness  │ 9.0   │ 0      │ 2       │ 0       │
│ structure   │ 7.5   │ 1      │ 5       │ 0       │
│ cleanup     │ 10.0  │ 0      │ 0       │ 0       │
└─────────────┴───────┴────────┴─────────┴─────────┘
✅ All categories above threshold
```


## License

MIT

© Lukas Mateffy
