# Qirsh · SP Testnet

Try a native EVM payment against Qirsh's chain adapter. This example uses the invoice chain support in [#21](https://github.com/AQaddora/qirsh/pull/21). It does not enable a new production chain.

Run from the Qirsh root with Node 24 and npm. The isolated example uses ethers for temporary browser wallets and native unit formatting. The tests use a fake RPC. Only the interactive checkout needs a network connection.

```sh
npm ci
cd sp-testnet
npm ci
npm test
npm run typecheck
npm start
```

Open http://127.0.0.1:4178/ (or set `SP_CHECKOUT_PORT` before starting the example). Switch between English and Chinese in the header. Use only free native USDSP on chain 78756. Refreshing destroys all three browser wallets. Restarting the process clears the in-memory Qirsh database.

1. Claim test tokens. The faucet funds the payer and may rate limit requests.
2. Create an invoice. Qirsh adds a small matching suffix to the base amount.
3. Pay from the temporary payer. Qirsh checks the transaction automatically. For an external test wallet send the exact amount to the invoice address and verify its transaction hash instead. Do not pay twice. Check payment retries verification for a submitted hash and refreshes status.
4. Check that the invoice is paid and the local signed payment webhook count is one. **Sweep funds** transfers the invoice balance minus gas to the temporary merchant. This is a browser transfer, separate from Qirsh production forwarding.

This opt-in server imports Qirsh invoice, watcher and webhook services. It uses a separate in-memory project and a loopback webhook receiver. The legacy network slot is an internal database key. No TRON client is connected. The SP adapter only checks submitted hashes against the SP test RPC, accepting a successful native transfer in a canonical block with one confirmation. This does not scan arbitrary incoming payments or handle reorganizations. The test faucet and RPC need internet access. The server never receives a private key. Do not expose the demo outside localhost. No external wallet, API key, mainnet funds or production configuration is required.
