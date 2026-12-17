# MaxoTel Hosted PBX pilot runbook

For database-backed extension provisioning and the 802/804 staging
migration, use the [extension management runbook](maxotel-extension-management.md).
For daily extension changes use the [administrator guide](../maxotel-extension-administration.md).

## Prepare the isolated MaxoTel route

1. Confirm with MaxoTel that the customer plan supports FreeSWITCH registering
   two dedicated Hosted PBX extensions. Check the
   [MaxoTel usage policy](https://www.maxo.com.au/support/policies/usage-policy).
2. Record the current test DID destination. Prepare one test DID and one test
   queue with two dedicated extensions and a voicemail destination. Obtain a
   test caller, a way to see queue routing and voicemail in MaxoTel, and the
   provider source CIDRs for the deployment.
3. Apply migration `054_maxotel_inbound.sql` through the usual application
   migration flow. Set the private gateway credentials and
   [MaxoTel environment configuration](../environment-configuration.md#maxotel-hosted-pbx).
   Keep metadata headers blank until their provider attribution and values
   have been confirmed. Use the existing external Sofia profile and outbound
   trunk. Enable only the mapped pilot extensions.
4. Check **Inbound routing → MaxoTel Hosted PBX** for both extensions
   before pointing the test DID at the pilot queue. Verify the registration
   contacts and each agent login. The administrator API returns public
   extension status and never returns the SIP password.

## Run acceptance

Run the disposable full-stack test with `npm run test:maxotel:local`. It builds
the web client, uses the product API boot and FreeSWITCH entrypoint, and starts
Chromium, PostgreSQL, a SIP registrar and a PCMU peer in an isolated test
network. Use Node.js 22+ and Docker. Run `npm run test:maxotel:managed`
for the database-backed path with real Chromium UI operations, SIP Digest
registration and switch restart coverage. The test can use local Playwright Chromium
through `nsenter`, or a pinned Playwright Docker image on the same isolated
network. If the Docker daemon runs with a separate process namespace, the test
selects the Docker browser automatically. Set `MAXOTEL_BROWSER_DOCKER=1` to
choose it explicitly. The harness writes sanitized SIP outcomes,
decoded tone measurements, terminal DB and switch checks, image identifiers,
the base Git revision and build file hashes in its printed artifact directory.
The two tones are 660 Hz from the SIP peer and 880 Hz from Chromium with Agent
Desk’s Natural microphone processing profile.

For the authorized MaxoTel route, place a call with each agent available.
Confirm that the expected Agent Desk shows the caller, Accept is manual, both
ends can hear the other side, and Hang up at either end closes both channels.
Use the same call IDs or synchronized timestamps to correlate the SIP route,
browser, and Call History. Then keep an agent occupied on an outbound call and
check that MaxoTel tries the next extension. Repeat with both agents
unavailable, and leave and retrieve a message on the configured MaxoTel
mailbox. Verify queue outcomes in MaxoTel for those same calls.

Repeat with an ignored offer, an expired offer and caller cancellation. Capture
the actual SIP behavior and check whether MaxoTel confirms an answer elsewhere.
Use only provider-generated metadata whose values are stable on the tested
route. Verify ring groups and direct extensions separately before routing
traffic through them.

## Ring All withdrawal

Staging PR #21 confirmed that both admitted legacy legs received automatic 180. MaxoTel sent the losing CANCEL 2.229 ms after the winning INVITE received 200. The losing card and ringtone cleared about 1.54 s after bridge with
`answered_elsewhere`. A separate early caller hangup produced `canceled` on
both legs. Repeat these checks after switching to managed Contacts.
[Staging PR #21](https://github.com/sptmru/outbound-freeswitch-dialer/pull/21)

Run `npm run test:maxotel:local` and inspect the printed directory's
`maxotel-report.json`. The two Chromium sessions measure DOM removal and the
looping audio element's pause event on the same host clock as FreeSWITCH.
The local regression limit is 2.5 seconds from the confirmed bridge or early
CANCEL. The 15-second unanswered deadline stays unchanged.

| Local scenario | Evidence and expected behavior                                                                                                                                                                                          |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cancel`       | Distinct dialogs, no provider key. The peer sends CANCEL after bridge. Match Call-ID, top Via branch and numeric CSeq. Expect 200 for CANCEL, 487 for INVITE, `recv_cancel`, `canceled` and no expired-offer increment. |
| `verified`     | The trusted test peer supplies a unique shared `X-Lab-Call`. No losing CANCEL is sent. Expect `answered_elsewhere`, exact UUID release, no expired-offer increment and no effect on a fresh call from the same caller.  |
| `pickup`       | Both admitted legs receive 180. The peer sends CANCEL with `Reason: SIP;cause=200` on the losing transaction. Expect `answered_elsewhere` with no expired-offer increment, even without a shared key.                   |
| `no-signal`    | Both legs receive 180. Without a key or CANCEL, the second dialog remains independent. Expect actual expiry, 480 and `not_answered`.                                                                                    |

The ingress Lua script parks the validated channel. The API checks registration,
Desk readiness and availability before creating an offer. It also checks the
live WebRTC contact against the verified Desk binding to catch disconnects
between registration checks. After the offer
commits, the worker sends `uuid_ring_ready` to that leg. Verify a 180 response
on each admitted INVITE and no 180 on rejected attempts. Accept reserves the
slot and starts the authorized browser service INVITE. The switch checks that
the exact browser leg answered before answering and bridging the PBX leg.
Neither Accept nor CHANNEL_ANSWER establishes a winner.

Only configure `MAXOTEL_CALL_ID_HEADER` after verifying the provider's
[identity guarantees](../environment-configuration.md#maxotel-hosted-pbx).
For correlated offers a competing Accept returns HTTP 409
`call_outcome_uncertain` while the first connection is pending. Refresh and
retry if the first leg fails and the offer is still open. After a confirmed
bridge the ingress worker rechecks pending siblings under the recipient lock,
closes them and refuses their exact parked channels. A restart can repeat the
check using the persisted bridge. The normal terminal evidence path finalizes
history and cleanup. A received CANCEL with a SIP 200 Reason identifies an
answer elsewhere on that transaction. A plain CANCEL without a correlated
bridge remains `canceled`.

### Staging comparison on 17 December 2026

Two external calls reached queue 20255 on staging release `4550d96`. Both
agents received an offer. Agent 804 accepted both calls. The provider call
key was unset. All times below are UTC.

| Attempt  | Extension | SIP Call-ID                                           | Top Via branch           | INVITE CSeq |
| -------- | --------- | ----------------------------------------------------- | ------------------------ | ----------- |
| Control  | 804       | `1ca5d7aa0b6f79624b8afa7d7e0f58c6@202.52.129.64:5060` | `z9hG4bKbf47.ece10205.0` | 102         |
| Control  | 802       | `68c055820adbd0af080743c3042362e7@202.52.129.64:5060` | `z9hG4bK638.5a426117.0`  | 102         |
| With 180 | 804       | `0b0aafd7362c50b049dcae905570564a@202.52.129.64:5060` | `z9hG4bKc2d.99b273b3.0`  | 102         |
| With 180 | 802       | `0569d48c5e9aba5838b953763f3bf12f@202.52.129.64:5060` | `z9hG4bKffa5.30bb6f81.0` | 102         |

- At 12:44:42 both INVITEs received only 100 Trying before pickup. The
  bridge was confirmed at 12:44:47.719. No matching CANCEL was observed
  at the staging interface. The 802 card disappeared at 12:44:57.533,
  the ringtone stopped at 12:44:57.535 and the leg returned 480 at
  12:44:58.046. History showed `not_answered`.
- On the second call a one-time `uuid_ring_ready` on each admitted leg
  produced 180 at 12:45:58.236 and 12:45:58.347. FreeSWITCH sent the
  804 INVITE 200 at 12:46:04.284257. At 12:46:04.286548 the 802 CANCEL
  matched the 802 INVITE Call-ID, top Via branch, numeric CSeq and Request-URI.
  Responses were 200 to CANCEL and 487 to INVITE. The API observed
  `ORIGINATOR_CANCEL` and `recv_cancel`. The card disappeared at 12:46:05.393
  and the ringtone stopped at 12:46:05.396. The deployed release recorded
  `canceled` with no additional expired offer.

Repeat after deploying the automated change without manually issuing switch
commands. Verify the parsed SIP Reason on pickup and ordinary cancellation
on abandonment. If withdrawal fails again, compare both sides of the
transaction before attributing a missing packet to the provider.

### Provider trace request for the pilot

Send only with the deployment owner's approval. Request a filtered transaction
summary. Do not retain raw traces, authentication headers, registration traffic,
SDP, or caller numbers.

> Please trace Hosted PBX queue testqueuestaging (20255), Ring All, on
> 17 December 2026 from 09:41:58 to 09:42:31 UTC. Both INVITEs reached our
> FreeSWITCH at 09:41:58.457 UTC.
>
> - Extension 804, SIP Call-ID `262308f358e4add479cb369c7e680fe7@202.52.129.64:5060`.
>   We observed the PBX-facing answer at 09:42:02.397 and bridge at 09:42:02.457.
> - Extension 802, SIP Call-ID `2399e04477484e1c213cb9c54122c5dd@202.52.129.64:5060`.
>   Our endpoint recorded NO_ANSWER at 09:42:14.177 and an INVITE response
>   of 480 at 09:42:14.197. We have no received cancellation event.
>
> When did the PBX receive the 804 INVITE 200 OK? Did it send CANCEL on
> 802? Please compare the original 802 INVITE and CANCEL Call-ID, top Via
> branch and sent-by, numeric CSeq, Request-URI match and destination IP,
> port and transport. Include UTC timestamps, retransmissions and responses
> (200 or 481 for CANCEL, 487 or another final status for INVITE). If no
> CANCEL was sent, which queue condition prevented it? Does receiving only
> 100 Trying versus 180 Ringing change cancellation after pickup or caller
> hangup? Can you supply a PBX-generated X-header that is identical across
> all attempts, unique per original call and protected from caller input?
> Can this queue try one extension at a time and advance on 486 Busy Here
> after Busy or Ignore, preserving voicemail fallback?

For a separately authorized retest, compare the PBX trace with a live filtered
endpoint trace for those exact test dialogs. Use only UTC, direction, transport,
Call-ID, top Via branch, numeric CSeq, method, status and disposition. Match the
winning bridge, losing terminal event, offer closure, card disappearance and
ringtone stop. Repeat for caller abandonment before answer. Verify no open
legs, unresolved operations, reservations or occupied slots. Consider sequential
delivery only after the provider confirms the behavior and a pilot test verifies
Busy, Ignore and voicemail. Do not change routing during diagnosis.

## Roll back the pilot

Restore the test DID's previous MaxoTel destination and verify it with an
authorized test call before stopping pilot registrations. Allow connected
calls to finish. Set `MAXOTEL_ENABLED=false` and apply the configuration through
the regular deployment process. Leave migration 054 applied so Call History
retains source, caller and outcome. Verify the test DID's restored path, the
admin registration status and an ordinary outbound test through its existing
trunk. The queue and voicemail remain visible in MaxoTel.
