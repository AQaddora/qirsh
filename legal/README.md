# Legal templates

This folder holds starting points for the legal pages of a TronGate instance that other people use: a hosted gateway where an operator runs the server and merchants create projects on it.

These are templates, not legal advice. They were not written by a lawyer. They describe how the software behaves, but they cannot know who you are, your country, your customers or the businesses you accept. Have a lawyer in your jurisdiction review them before you publish them, and change anything that does not match how you run your instance.

| File | Served at | What it is |
|---|---|---|
| `terms-of-service.md` | `/legal/terms` | Terms between the operator and the merchants who use the instance |
| `privacy-policy.md` | `/legal/privacy` | What the instance stores and why |
| `acceptable-use-policy.md` | `/legal/acceptable-use` | Businesses and uses the operator does not accept |
| `risk-disclaimer.md` | `/legal/disclaimer` | Blockchain, token and software risks, and who is responsible for what |
| `cookie-notice.md` | `/legal/cookies` | The one cookie the dashboard sets |
| `payer-notice.md` | `/legal/payer-notice` | Short notice for customers paying on the checkout |

`/legal` lists all of them.

## Who is responsible for what

TronGate, the software, is open-source code published by its author, an individual, under the MIT license. It comes "as is", with no warranty and no liability, and the author has no service relationship with anyone who runs an instance, uses one, or pays through one.

A hosted instance is run by its operator, whoever sets it up (`OPERATOR_NAME`). The operator can be an individual; no company is needed. The operator alone is responsible for the instance, its merchants and users, and its compliance: anti-money-laundering and know-your-customer checks, sanctions screening, tax and data protection. These templates are written from the operator's side and say so in a "Who is responsible for what" section in the Terms, the Privacy Policy and the Disclaimer.

## Placeholders

The server fills these in at request time. Values are HTML-escaped.

| Placeholder | Environment variable | Default |
|---|---|---|
| `{{OPERATOR_NAME}}` | `OPERATOR_NAME` | `BRAND_NAME` |
| `{{OPERATOR_CONTACT}}` | `OPERATOR_CONTACT` | the text "the operator through the dashboard or the project's GitHub repository" |
| `{{OPERATOR_JURISDICTION}}` | `OPERATOR_JURISDICTION` | none |
| `{{EFFECTIVE_DATE}}` | `LEGAL_EFFECTIVE_DATE` | none |
| `{{SERVICE_URL}}` | `PUBLIC_URL` | `http://localhost:8080` |

`OPERATOR_CONTACT` is optional. It can be an email address or any short text. The templates only use it in sentences like "Contact {{OPERATOR_CONTACT}}.", so they read correctly with an email address and with the default text. Keep that pattern if you add sentences: write "Contact {{OPERATOR_CONTACT}}.", not "email us at {{OPERATOR_CONTACT}}".

`OPERATOR_JURISDICTION` is used in phrases like "the laws of {{OPERATOR_JURISDICTION}}", so give a place name such as `Palestine`. If it or `LEGAL_EFFECTIVE_DATE` is not set, the pages show a short banner saying the operator has not completed them. Set both before you open the instance to merchants.

Set `LEGAL_PAGES=false` to turn the pages off, for example when you publish your own legal pages elsewhere. The checkout footer and the dashboard sign-in page link to the Terms and the Privacy Policy while the pages are on.

## Editing

1. Edit the Markdown file here. Keep the template note block at the top: the build strips it before serving.
2. Run `npm run docs:build`.
3. Commit both the `.md` file and the regenerated `public/legal/*.html`. A test fails if the committed HTML no longer matches the Markdown.

Placeholders work only in running text, not in links, code or headings.
