# Instructions for agents working in this repo

tokentab is a public, stateless LLM token-cost estimator: a model plus split token
counts in, an estimated US-dollar cost at the published API list price out. Read
README.md for the product and the contract before changing anything.

## Rules

1. **Nothing private, ever.** This repository is public. No personal or client
   information, home-directory paths, hostnames, credentials, or references to any
   particular person's tools or workflow, in code, comments, tests,
   fixtures, examples, docs, or commit messages. Test fixtures use invented model ids
   (`acme-*`). `test/repo.test.ts` fails on home-directory paths; it cannot catch names,
   so check your diff.
2. **Never price an unknown as zero.** Anything that cannot be priced exactly from the
   data is `unpriced` with a reason. No fallback from a missing tier, band, or cache price
   to another price, and no fuzzy model matching.
3. **The contract is stable.** The request and response shapes in README.md ("Contract")
   are depended on by other programs. Adding an optional field is fine; renaming,
   removing, or changing the meaning of one is a breaking change and needs a new `/v2`.
4. **Estimating never touches the network.** Only `tokentab prices refresh` and
   `scripts/compare-openrouter.ts` fetch anything.
5. **No request logging.** The server must not log or store request bodies; the tests
   check it.
6. Default branch `master`. Commit with the same author identity as the existing history
   (`git log -1 --format='%an <%ae>'`). No tool or model attribution in commits, code, or docs.

## Checks before committing

```bash
bun install --frozen-lockfile
bun test
bun run typecheck
```

When you change the HTTP API, update `src/openapi.ts` and the README in the same
change; the tests compare the OpenAPI document with the route table.

When you refresh prices (`bun src/cli.ts prices refresh`), read the printed diff and run
the tests: a failing golden case in `test/golden.test.ts` means a provider price changed
or the data is wrong. Re-check the page named in the case before updating it.

## Deployment

This repository contains no deployment. The source is public at
https://github.com/MickeyMullin/tokentab. tokentab is not published to npm; do not
publish it, and do not push, unless the owner asks for that specific step. See
"Self-hosting" in README.md for how anyone can run the server.

Whoever hosts tokentab keeps their host-specific deployment instructions out of this
public repository. If an `AGENTS.local.md` exists beside this file (it is gitignored),
read it: it says where this host's deployment lives and how to run it. Without one,
there is nothing to deploy.
