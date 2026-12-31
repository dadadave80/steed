# Contributing to Steed

Thank you for helping. Bug reports, clearer words, tests and code are all welcome. By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

**Found a security problem?** Do not open an issue. Follow [SECURITY.md](SECURITY.md).

## Before you start

- For a small fix, open a pull request.
- For a new feature or a change to a contract, circuit or proof, [open an issue](https://github.com/dadadave80/steed/issues/new) first, so that nobody does the work twice.

## Run it

You need [Bun](https://bun.sh) in the version that [.bun-version](.bun-version) names. The contracts also need Rust and the Stellar CLI.

```sh
bun install --frozen-lockfile
bun run shipments
```

The page address is printed at the end. The money is test money on Stellar Testnet.

## Check it

Run these before you open a pull request:

```sh
bun run typecheck
bun run lint
bun test
```

| If you changed                      | Run this too                                                          |
| ----------------------------------- | --------------------------------------------------------------------- |
| The database or the server's stores | `bun run test:postgres`, with PostgreSQL 18 installed                 |
| A contract                          | `bun run contracts:test`                                              |
| Which files the hosted build needs  | `bun --no-env-file infra/dockerignore.ts`, and commit `.dockerignore` |

GitHub checks each pull request again. The **CI** check has to pass.

## Open a pull request

- Branch from `main`, with a name that says what it is for, such as `fix/date-picker-focus`.
- Keep it to one subject.
- Start the title with its kind: `feat:`, `fix:`, `docs:`, `test:` or `ci:`.
- Say what changed, why, and what you did not check.
- Add a test that fails without your change.
- Write for people in plain, short sentences. Do not claim more than the code proves.

Never commit a key, a password or an `.env` file.

## License

Your work comes under the license of the part you change. The core contracts and the SDK use Apache-2.0. Other original work uses GPL-3.0-only. [LICENSE](LICENSE) has the details.
