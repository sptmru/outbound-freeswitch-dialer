# MaxoTel Hosted PBX pilot runbook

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
4. Check **Inbound routing → Check MaxoTel registrations** for both extensions
   before pointing the test DID at the pilot queue. Verify the registration
   contacts and each agent login. The administrator API returns only the agent
   IDs, extension numbers and registration states.

## Run acceptance

Run the disposable full-stack test with `npm run test:maxotel:local`. It builds
the web client, uses the product API boot and FreeSWITCH entrypoint, and starts
Chromium, PostgreSQL, a SIP registrar and a PCMU peer in an isolated test
network. Use Node.js 22+ and Docker. The test can use local Playwright Chromium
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

Run `npm run test:maxotel:local` and inspect the printed directory's
`maxotel-report.json`. The two Chromium sessions measure DOM removal and the
looping audio element's pause event on the same host clock as FreeSWITCH.
The local regression limit is 2.5 seconds from the confirmed bridge or early
CANCEL. The 15-second unanswered deadline stays unchanged.

| Local scenario | Evidence and expected behavior                                                                                                                                                                                          |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cancel`       | Distinct dialogs, no provider key. The peer sends CANCEL after bridge. Match Call-ID, top Via branch and numeric CSeq. Expect 200 for CANCEL, 487 for INVITE, `recv_cancel`, `canceled` and no expired-offer increment. |
| `verified`     | The trusted test peer supplies a unique shared `X-Lab-Call`. No losing CANCEL is sent. Expect `answered_elsewhere`, exact UUID release, no expired-offer increment and no effect on a fresh call from the same caller.  |
| `no-signal`    | Without a key or CANCEL, the second dialog remains independent. Expect actual expiry, 480 and `not_answered`. This control reproduces the unresolved provider symptom.                                                  |
| `ring-ready`   | The test issues `uuid_ring_ready` only for admitted pending UUIDs. Check the actual UDP 180 responses. Without a key or CANCEL the losing offer still expires. Production signaling is unchanged.                       |

The ingress Lua script parks the validated channel. The API checks registration,
Desk readiness and availability before creating an offer. Accept reserves the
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
history and cleanup. An independent cancellation without proof of a competing
bridge remains `canceled`.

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
