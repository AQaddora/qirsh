# TronGate forwarder contracts

Two small contracts behind forwarder mode (one deposit address per invoice). The design and its reasoning are in
`docs/design/forwarders.md`: section 1 for the basics and section 11 for this version (v2), which adds an optional
sweep fee bound into each deposit address.

| File | What it is |
|---|---|
| `TronGateForwarder.sol` | Logic contract. Every deposit address is an EIP-1167 clone of it. No owner; it obeys only the factory. Its only storage is `feePaid`, what the address has paid its fee collector. |
| `TronGateForwarderFactory.sol` | Ownerless, stateless CREATE2 clone factory (`VERSION() == 2`). `deploy`, `flush`, `flushTRX`, `flushMany` and the `balancesOf` and `feesPaid` lenses. All permissionless. |
| `test/Mocks.sol` | Test-only tokens and receivers (a USDT that returns `false`, a lying token, a re-entering token, a TRX-rejecting receiver). Never deployed. |
| `artifacts/forwarders.json` | Committed build output (`version`, ABI, creation and runtime code, immutable ranges, selectors). The server reads only this file. |

## How the destination and the fee are bound

```
create2Salt   = keccak256(abi.encode(address destination, address collector, address feeToken, uint256 fee, bytes32 salt))
cloneInitCode = 3d602d80600a3d3981f3363d3d373d3d3d363d73 ++ implementation20 ++ 5af43d82803e903d91602b57fd5bf3
depositAddr20 = keccak256(0x41 ++ factory20 ++ create2Salt ++ keccak256(cloneInitCode))[12..32]
depositAddr   = base58check(0x41 ++ depositAddr20)
```

TRON's CREATE2 uses `0x41` where Ethereum uses `0xff`. The factory finds out which one the chain uses in its
constructor (it creates a probe clone and checks which formula reproduces its address), so the same bytecode runs on
TRON and in the EVM tests. The off-chain derivation is `src/tron/create2.ts`.

Every factory entry point takes the terms `(destination, collector, feeToken, fee, salt)`, derives the clone address
from them and tells that clone to pay `destination`. A different destination is a different address, so nobody (not
the fee payer, not a stranger, not a compromised gateway) can make a deposit address pay anyone but the wallet hashed
into it. The salt of an invoice is `keccak256("TronGate forwarder salt v1:" ++ invoice_id)`; it is public and only
makes addresses distinct.

The sweep fee is bound the same way. `fee` is the **total** the address may ever pay, in base units of `feeToken`, to
`collector`. An address without a fee has `collector = feeToken = address(0)` and `fee = 0`; any other mix reverts
(`TG: bad fee terms`). Rules the forwarder enforces:

- The fee is taken once. The clone stores `feePaid`; later flushes (top-ups, late or extra payments) take nothing more.
- The fee is taken only in `feeToken`. Other tokens and TRX go to the destination whole.
- Dust rule: the fee is taken only when the balance is larger than the unpaid fee. Otherwise the whole balance goes
  to the destination and the fee stays owed. A flush never pays the collector without paying the destination.
- A collector that cannot receive (frozen by the token) is skipped: the destination is paid in full.
- Naming another collector, fee or fee token addresses a different, empty clone, exactly like another destination.

TRON USDT returns `false` from a successful `transfer()`. The forwarder ignores the return value and checks only how
its own balance changed: by exactly the fee for the fee transfer, and downwards for the destination transfer.

## Compiling

```
npm ci                                      # installs solc 0.8.19 (solc-js) as a devDependency
npm run contracts:build                     # same as: node scripts/compile-contracts.mjs
node scripts/compile-contracts.mjs --check  # exit 1 if the committed artifact does not match the sources
```

`contracts:build` writes `artifacts/forwarders.json`. Commit that file whenever you change a contract: the server
reads only the artifact at run time and never runs a compiler, and the Docker image copies just `contracts/artifacts`.

Fixed settings, also recorded in the artifact's `compiler` field: solc `0.8.19+commit.7dd6d404`,
`evmVersion: "london"` (no `PUSH0`, which the TVM does not support), optimizer on with 200 runs,
`metadata.bytecodeHash: "none"` (so the bytecode does not depend on file paths or comments). With other settings
the bytecode changes and factory verification fails.

`test/contracts.test.ts` recompiles the sources and fails if the committed artifact differs, checks that neither
contract contains `PUSH0` or `SELFDESTRUCT` (and the forwarder no `DELEGATECALL`), then runs both contracts on
`@ethereumjs/evm`, including a USDT mock that returns `false` from a successful `transfer()`.

## Verifying that deployed bytecode matches the artifact

There are two links to check: the sources to the artifact, and the artifact to the chain.

1. **Sources to artifact.** `node scripts/compile-contracts.mjs --check` compiles the `.sol` files with the fixed
   settings and compares the result with `artifacts/forwarders.json`.
2. **Artifact to chain.** `npm run admin -- verify-factory --network <mainnet|nile|shasta> <factory address>`
   (in Docker: `docker compose exec trongate node dist/cli.js verify-factory …`). It asks a solidity (final) node and
   requires all of the following, then records the factory in the database:
   - the factory's runtime code equals the artifact's `deployedBytecode` once the bytes listed in `immutableRanges` are
     zeroed in both (solc leaves immutables as zeros in its output; the chain has the real values there);
   - `implementation()` holds the artifact's forwarder runtime code, and the forwarder's immutable `factory` is this
     factory;
   - `create2Prefix()` returns `0x41`;
   - `cloneCodeHash()` equals the hash of the EIP-1167 clone code computed locally;
   - every code reference of every immutable holds the expected value (the artifact's `immutables` lists them per
     variable: `implementation` appears twice and `cloneCodeHash` and `create2Prefix` three times each in the
     factory's code, and the getters read only one copy, so a factory with one patched copy would otherwise pass);
   - `VERSION()` returns 2 (a factory of the previous version fails here and on the code comparison);
   - `forwarderAddress()` on-chain equals the local derivation in `src/tron/create2.ts`, for random inputs with and
     without fee terms and for inputs with leading zero bytes, and another collector or fee gives another address;
   - a dry run (`triggerconstantcontract`, nothing is sent) of `deploy()` creates the clone at the derived address, and
     a dry run of `flushTRX()` on that empty clone succeeds and moves nothing, with and without fee terms;
   - `feesPaid()` of an address that is not deployed is 0.

   The server runs the same check at startup for every configured `FORWARDER_FACTORY_*`, and never derives a deposit
   address from a factory that has not passed it.

To compare by hand, fetch the runtime code and mask the immutable ranges yourself:

```bash
curl -s -X POST https://nile.trongrid.io/wallet/getcontractinfo \
  -H 'Content-Type: application/json' -d '{"value":"<factory T… address>","visible":true}' > /tmp/factory.json
node -e '
const art = require("./contracts/artifacts/forwarders.json").contracts.TronGateForwarderFactory;
const chain = Buffer.from(require("/tmp/factory.json").runtimecode, "hex");
const want = Buffer.from(art.deployedBytecode, "hex");
for (const r of art.immutableRanges) chain.fill(0, r.start, r.start + r.length);
console.log(chain.equals(want) ? "runtime code matches the artifact" : "MISMATCH");'
```

On mainnet use `https://api.trongrid.io`. A factory you did not deploy yourself should also be looked at once on
Tronscan before you enable a project with it.

## Deploying the factory

The factory is ownerless and stateless, so one deployment per network can serve any number of TronGate installs, and
whoever deploys it gains no control over it. No canonical address is built into `src/config.ts` yet, so for now each
operator deploys their own or verifies one they trust.

1. Create and fund a fee wallet: `npm run admin -- fee-wallet new`, put the key in a file, set
   `FEE_PAYER_PRIVATE_KEY_FILE`, and send the address TRX (faucet TRX on Nile; about 150 TRX on mainnet, the
   deployment uses about 1M energy, roughly 100 TRX at today's price).
2. `npm run admin -- deploy-factory --network nile [--fee-limit-trx 500] [--force]`. The CLI builds the deployment
   through TronGrid, checks the returned transaction against the artifact's creation code before signing (owner, no
   TRX value, `consume_user_resource_percent` 100, expected contract address), broadcasts it, waits for it to become
   final, and runs the verification above. `--force` is needed when a factory is already configured for that
   network.
3. Add the printed line (for example `FORWARDER_FACTORY_NILE=T…`) to the environment and restart.
4. Before mainnet, go through the Nile checks in `skills/trongate-test-payments/SKILL.md`.

## Flushing by hand on Tronscan

If the gateway is gone, anyone can still move the funds of a deposit address to its wallet. Open the factory contract
on Tronscan, *Contract* > *Write Contract*, connect any wallet that has some TRX for energy, and call:

- `flush(destination, collector, feeToken, fee, salt, token)` for USDT (token `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t` on
  mainnet) or any other TRC-20.
- `flushTRX(destination, collector, feeToken, fee, salt)` for TRX.

`destination` is the project's wallet and `salt` is the invoice's salt (shown on the invoice, or recomputed from the
invoice id as above). `collector`, `feeToken` and `fee` are the invoice's fee terms: `forwarder.collector`,
`forwarder.fee_token` and `forwarder.fee_units` in its JSON and webhooks, and the `collector`, `fee_token` and
`fee_units` columns of `npm run admin -- forwarders`. For an address without a fee, enter the zero address
(`T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb`) for both and `0` for the fee. `forwarderAddress(…)` with the same five values
should return the deposit address first; if it does not, the inputs are wrong and the call would flush a different,
empty address. Set a fee limit of at least 150 TRX for a first flush (it deploys the clone).

A manual flush follows the same rules as the gateway's: the bound fee goes to the bound collector if the address has
not paid it yet and holds more than it, the rest to the destination.

From the command line, without the gateway's database:

```
npm run admin -- recover-forwarder --network mainnet --factory T… --destination T… --invoice inv_… \
    [--collector T…] [--fee 1.5] [--trx | --token T…]
npm run admin -- recover-forwarder … --invoices-file ids.txt --send     # one invoice id per line; --send flushes
```

It verifies the factory on-chain, prints each address, its salt and its token balance, and with `--send` flushes
through the fee wallet (`FEE_PAYER_PRIVATE_KEY` or `_FILE` must be set). It never sends a flush whose dry run moves
nothing.

The fee terms are part of each address, so the command needs them too. `--collector` and `--fee` (in token units,
for example `1.5`) default to `FEE_COLLECTOR_ADDRESS` and `SWEEP_FEE_DEFAULT` from the environment, which is what
invoices of a project without its own fee were created with. Pass `--fee 0` for addresses created without a fee, and
the project's own fee if it had one. A wrong guess is harmless: it derives a different address, which shows no
balance, and nothing is sent.

### Deposit addresses of the previous contract version (v1)

v1 factories and addresses use `keccak256(abi.encode(destination, salt))` and three-argument calls. This build never
derives from or signs for a v1 factory. Invoices created before the upgrade keep their v1 address and are marked
"previous contract version" instead of being swept. Their funds can be moved by anyone on Tronscan through the **v1**
factory (the `forwarder.factory` of that invoice): `flush(destination, salt, token)` or `flushTRX(destination, salt)`.

TRC-10 tokens sent to a deposit address cannot be recovered, and funds sent to the logic contract itself cannot either.
