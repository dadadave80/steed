# Security

Steed is a prototype on Stellar Testnet. Its money is worthless, its contracts are unaudited, and its proving key came from a test setup with one contributor. Do not use it with real money or real medicine. [What it does not prove](README.md#what-it-does-not-prove) lists the known limits.

## Report a problem

**Do not open a public issue for a security problem.** Use [a private report](https://github.com/dadadave80/steed/security/advisories/new) instead. Only the maintainer sees it.

Please say:

- what somebody could do with it
- the steps that show it, or a small test
- the commit, page or contract address you used

We read every report and answer it there. This is a small project, so there is no fixed response time and no reward. We credit you in the fix if you want that.

## What we want to hear about

- a waybill that pays the wrong party, pays twice, or can be paid with a false proof
- goods, names, places or notes of a private order that the server or a stranger can read
- a way to act as another company, or to use its passkey or session
- a key, password or token in this repository or in the hosted site

## Please do not

- load or flood the hosted site, or use up its test money. Run your own copy with `bun run shipments`
- open or change what belongs to somebody else
- publish the problem before a fix is out

## Supported version

Only the newest commit on `main` gets fixes. Contracts already on Testnet are not changed. A fix there means a new contract.
