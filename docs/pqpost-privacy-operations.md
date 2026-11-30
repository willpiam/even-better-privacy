# PQPost privacy operations

## Service providers and retention

| Service | Data handled | Evidence and checks |
| --- | --- | --- |
| Cloudflare website and DNS | Web requests and operational metadata | The production site uses Cloudflare Workers. Confirm applicable account terms and retention for enabled logging products. [Cloudflare DPA](https://www.cloudflare.com/cloudflare-customer-dpa/) |
| Render key service and database | Published identity data, mailbox address and identity link, publication consent records when collected, and service logs | DNS and the deployment documentation identify Render. Confirm the service and database regions and actual log and backup retention. [Render DPA](https://render.com/dpa) · [Render regions](https://render.com/docs/regions) |
| Hetzner mailbox hosting | Mail login records, messages, message metadata, and attachments | The public mail host resolves to a Hetzner network registered in Finland. Confirm the configured instance and backup locations and the snapshot expiration schedule. [Hetzner locations](https://docs.hetzner.com/cloud/general/locations/) · [Hetzner data protection](https://docs.hetzner.com/general/company-and-policy/data-protection-at-hetzner/) |

Keep the terms that apply to each actual account in the private vendor records with the date they took effect. Check subprocessors, security and incident-notification terms, and how data is returned or deleted. Confirm retention for service logs, backups, retired addresses, and test payment records in the operator accounts. Public vendor terms do not show the account's settings or which agreement applies.

Mailbox deletion removes the active account, mailbox content, and any publication consent record. Address retirement and revocation records can remain to prevent reassignment and impersonation. Review retention for each remaining record against its purpose. [Privacy policy](https://pqpost.com/privacy)

## Requests and incidents

1. The PQPost operator is responsible for monitoring `postmaster@pqpost.com` and `abuse@pqpost.com`. Record the company's privacy officer designation internally. Use **Privacy Officer, Starling Kestrel Laboratories Inc.** as the public title and `postmaster@pqpost.com` for access, correction, deletion, and complaints. Provide the business address and identify the person when required by applicable privacy law. Record the request date, requested action, response deadline, verification method, and outcome in a restricted location. Keep request contents and account identifiers out of public GitHub issues. [OPC accountability guidance](https://www.priv.gc.ca/en/privacy-topics/privacy-laws-in-canada/the-personal-information-protection-and-electronic-documents-act-pipeda/p_principle/principles/p_accountability/)
2. Verify mailbox ownership before disclosing or deleting its data. Use the signed or fresh challenge described in the mail server procedure. For deletion, follow the same procedure and confirm completion at a reply address the requester can still access. For a request about other published identity data, verify control of the relevant identity and review the relevant record before responding. [Hosted mailbox deletion procedure](../mail-server/README.md#mailbox-deletion-requests)
3. Escalate suspected personal data breaches to the responsible operator. Contain the incident, assess the affected data and risk, preserve evidence securely, and document when notification is required. Where PIPEDA applies, keep a record of each breach and notify the regulator and affected people when a breach creates a real risk of significant harm. [OPC breach guidance](https://www.priv.gc.ca/en/privacy-topics/privacy-for-businesses/privacy-breaches-at-your-business/gd_pb_201810/)
4. Route `abuse@pqpost.com` to a private inbox that someone checks. Verify delivery before listing the address in the approved terms. Triage reports there and escalate urgent abuse or security issues to the operator. [Mail server setup](../mail-server/README.md#5-configure-stalwart-web-admin)

## Releases

- Verify the public privacy and deletion URLs from outside the app. Confirm that the request address reaches the private support inbox.
- Check the data inventory against the app build and services used for the release. Compare the inventory and deletion link with the submissions in Play Console if the app is distributed there. [Android Data safety inventory](../mobile/PLAY_DATA_SAFETY.md)
- When changing the signup publication notice, keep its version in sync in the desktop and Android clients and the key server. Preserve the text of earlier versions in repository history.

## Mailbox terms rollout

- Offer hosted mail broadly and apply specific market restrictions where laws or the ability to support the service warrant them. Review requirements before targeting a market, including standard-form contract language where Québec rules apply. [Québec contract guidance](https://www.oqlf.gouv.qc.ca/francisation/entreprises/contrats-adhesion.html)
- After approval, publish the exact version 1 text at `https://pqpost.com/mailbox-terms/v1`. Describe the version and timestamp recorded at signup in the privacy policy. Mailbox deletion removes the active terms acceptance record. Keep a copy of each terms version at its original URL.
- Distribute client builds that support mailbox terms before setting `MAILBOX_TERMS_REQUIRED=true` on the key server. New hosted accounts must then confirm eligibility and agree to the current terms as well as the publication notice. Older builds will need an update to create mailboxes.

## Experimental HQC mailboxes

The key server stores the HQC wire variant with the published public keys and
the exact hosted domain with each mailbox. Before retiring an implementation,
set `EBP_ENABLE_HQC=false` to pause new experimental identity and mailbox
registrations. Allow in-flight signups to finish before taking inventory.

For the HQC-5 v5.1 rollout, use this read-only PostgreSQL query to identify the
mailboxes to review.

```sql
SELECT m.username || '@' || m.domain AS email, m.identity_fingerprint, m.stalwart_id
FROM mailboxes AS m
JOIN identities AS i ON i.fingerprint = m.identity_fingerprint
WHERE m.domain = 'test.pqpost.com'
  AND i.encryption_key_type = 'hqc'
  AND split_part(i.fingerprint, '1', 1) IN ('ebp_testsh', 'ebp_testdh')
  AND (i.encryption_key_details::jsonb ->> 'variant') = 'hqc_5_v5_1';
```

Review incomplete provisioning in Stalwart and any test payment orders for
the same identities and domain. For each reviewed hosted mailbox use
`scripts/delete_hosted_mailbox.ts` with its full test address and identity
fingerprint. The script deletes the Stalwart mailbox, retires the address, and
records the deletion in the key server.

Assign a distinct wire variant and HD derivation domain to a replacement HQC
implementation before reopening experimental signup. Keep the test domain
and test fingerprint prefix for experimental registrations.
- Apply this rollout to new mailboxes. Existing sign-in, recovery, and deletion continue through their normal flows. Verify the aggregate number of existing mailboxes before any later rollout to existing users.
