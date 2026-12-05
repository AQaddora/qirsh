<!-- template-note:start -->
> **Template, not legal advice.** This is a starting point for operators of a TronGate instance. It was not written by a lawyer: check the cookie rules in your jurisdiction, and fill in every placeholder.
<!-- template-note:end -->

# Cookie Notice

Effective date: {{EFFECTIVE_DATE}}

The gateway that {{OPERATOR_NAME}} runs at {{SERVICE_URL}} uses one cookie, and only for people who sign in to the dashboard.

## The one cookie

| Name | Purpose | Set when | Lifetime |
|---|---|---|---|
| `tg_session` | Keeps a dashboard user signed in | You sign in to the dashboard | 12 hours by default, or until you sign out |

Details:

- It holds a random session token. The server stores only a hash of it.
- It is `HttpOnly`, so scripts on the page cannot read it.
- It is `SameSite=Strict`, so your browser does not send it with requests from other sites.
- It is `Secure` when the gateway runs over HTTPS, so it is never sent over plain HTTP.
- Signing out deletes it. Changing your password or being removed by an administrator ends the session on the server.

The operator can change the lifetime with the `SESSION_TTL_HOURS` setting.

## Pages without cookies

The checkout page, the home page, the documentation and these legal pages set no cookies. Customers who pay an invoice get no cookie at all.

## No analytics or tracking

There are no analytics, advertising or tracking cookies, and no third-party scripts that could set them.

The dashboard keeps one value in your browser's local storage: the id of the project you opened last, so it can open it again next time. It never leaves your browser and is not used to track you.

## Consent

This cookie is strictly necessary for signing in. In many jurisdictions such cookies do not need a consent banner, but rules differ, so the operator should check the laws of {{OPERATOR_JURISDICTION}}.

## Contact

For questions about this notice, contact {{OPERATOR_CONTACT}}. See also the [Privacy Policy](/legal/privacy).
