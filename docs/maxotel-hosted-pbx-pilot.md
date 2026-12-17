# MaxoTel Hosted PBX Pilot

This plan follows the [MaxoTel inbound routing decision](adr/0004-maxotel-hosted-pbx-inbound-routing.md).
The integration is disabled by default. Staging PR #21 verified automatic
SIP 180 after admission, exact losing-transaction CANCEL with a SIP 200
Reason, early caller cancellation and terminal cleanup for the 802/804
Ring All route. This live result used legacy provisioning. Repeat the provider
checks for managed extension Contacts after cutover.
[Staging PR #21](https://github.com/sptmru/outbound-freeswitch-dialer/pull/21)

## Scope

- Use one test DID, one MaxoTel queue, and two Dialler agents. Assign each agent
  a dedicated MaxoTel SIP extension. Keep test callers on the configured MaxoTel
  route through agent selection, timeout, and voicemail.
- In Agent Desk, show the caller's number and let the agent answer manually and
  end the call. Show the outcome in Dialler Call History for calls presented in
  Agent Desk.
- Use MaxoTel for inbound queue statistics and voicemail. A caller who reaches
  voicemail without a call being presented in Agent Desk is reported in MaxoTel.
- Preserve existing Dialler outbound calling. While an agent is on a Dialler
  outbound call, Agent Desk must neither ring nor show that agent a second call.
  MaxoTel may attempt delivery if the Dialler declines it before alerting the
  agent and MaxoTel continues along its configured route.
- The pilot does not require inbound transfers, conversation recording, voicemail
  playback in the Dialler, or importing MaxoTel queue statistics into the Dialler.
  Ring groups and direct extension routes need their own provider checks before
  they carry live traffic through this integration.

## Extension provisioning and expansion

- Provision a server-owned mapping from each participating Dialler agent to a
  dedicated MaxoTel SIP extension. FreeSWITCH registers the extension. Keep SIP
  passwords encrypted in PostgreSQL in managed mode. Agent Desk uses its existing
  FreeSWITCH media connection. [Administrator guide](maxotel-extension-administration.md)
- Enable agents by extension mapping in the Dialler. Add queues and DIDs in
  MaxoTel. The same admission rules apply to every participating extension.
  Several MaxoTel routes can share an extension. A separate Dialler switch per
  route would require trusted route identity at ingress.

## Offer and history behavior

- Resolve the recipient from the trusted, enabled extension registration. The
  incoming caller number is display data. It does not identify the recipient.
- Reuse the authoritative Dialler interactive slot. A pending MaxoTel offer
  defers automatic outbound for that agent. An explicit outbound start may
  dismiss the pending offer if it wins admission. An accepted inbound call owns
  the slot and excludes a new outbound start. Evaluate these transitions on the
  server. This priority applies once the Dialler has received the PBX offer.
- An agent on pause, outside Agent Desk, or missing a fresh verified browser
  binding receives no offer. Resume makes the agent eligible once the Desk is
  ready and the slot is free. Pausing an agent leaves their active call intact.
- Send SIP 180 Ringing on the exact parked extension leg after committing an
  eligible offer. Decline unavailable agents without sending 180. Wait for
  the agent to accept and for the browser leg to be ready before
  answering the MaxoTel leg. On PBX cancellation or expiry, clear the matching
  pending offer and stop its ringtone. Only the matching call's terminal evidence
  can release an occupied slot.
- **Ignore** closes that agent's offer and lets MaxoTel continue routing. Treat
  retransmissions of the same SIP transaction idempotently. Suppress a new offer
  to the same agent after Ignore only if verified provider identity proves it is
  the same MaxoTel call. Caller number alone is insufficient. A new call from
  the same caller remains eligible.
- Record the caller's number, agent, and outcome in Dialler Call History when
  the call was presented in Agent Desk. Include the MaxoTel DID or queue when
  provider evidence identifies it. Add source-aware inbound storage and keep the
  existing identity requirements for calls routed by a Dialler queue. Keep
  MaxoTel queue statistics and voicemail in MaxoTel.
- Record a received CANCEL with a SIP cause of 200 as answered elsewhere.
  Record an ordinary cancellation as canceled unless a verified provider
  call ID links the offer to a confirmed bridge on another extension. These
  offers do not count as missed calls for that recipient.
- With a verified provider call ID, simultaneous Accept requests across
  extensions can start only one connection at a time. While it connects, the
  other agent can retry after failure. The first confirmed bridge withdraws
  pending siblings and suppresses further delivery of that provider call.
  Without a verified ID, the PBX must cancel each outstanding transaction.
  Follow the [Ring All checks](runbooks/maxotel-hosted-pbx-pilot.md#ring-all-withdrawal)
  before expanding the pilot.

## Implementation sequence

1. Verify the customer plan supports FreeSWITCH registration. On the isolated
   MaxoTel route, validate two distinct registration contacts, trusted recipient
   matching, caller identification, and the SIP responses that let PBX routing
   continue for busy and unavailable extensions. Observe whether provider
   signaling preserves the original DID, queue, and call identity.
2. Add the disabled-by-default extension mapping and provider ingress. Keep
   provider leg identity durable through retries, cancellations, and restarts.
   Route mapped calls to a specific agent using existing call coordination and a
   server-authorized browser offer. Reuse the admission lock and slot primitives
   with provider-route eligibility. The current Dialler queue offer eligibility
   depends on queue membership, campaign, and queue deadline.
3. Add source-aware history storage and the Agent Desk call controls. Verify
   state progression, exact leg cleanup, and compatibility with existing
   Dialler-queue and outbound history.
4. Run isolated database, FreeSWITCH, and browser acceptance before rerunning
   the acceptance matrix through the test MaxoTel route. Compare PBX evidence,
   observed SIP signaling, Agent Desk state, decoded audio at both ends, and
   persisted outcomes for the same calls.

Use the existing coordinated database suite (`npm run test:inbound:db:isolated`),
FreeSWITCH queue, acceptance, and recovery suites (`npm run test:queue:freeswitch`,
`npm run test:acceptance:freeswitch`, and `npm run test:recovery:freeswitch`), and
the real SIP.js browser harness (`npm run test:desk:browser`) as regression
checks. Add MaxoTel ingress cases to the appropriate harness. Use the existing
queue-cancellation cases as a model for cancellation before admission, before
browser answer, and during the final answer race.

## Acceptance

| Scenario                                                                                             | Expected result                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Call the test DID with an available agent                                                            | MaxoTel selects an agent. The intended Agent Desk shows the caller's number. Manual answer connects two-way audio. Hangup ends both legs and Call History shows the outcome. |
| Call the test DID while one agent is on a Dialler outbound call                                      | The busy agent sees and hears no inbound offer. The outbound call continues. The second agent can answer the inbound call.                                                   |
| End the first agent's outbound call, make them the only available agent, and call the test DID again | The first agent can receive and answer the next inbound call.                                                                                                                |
| Call the test DID while both agents are on Dialler outbound calls                                    | Neither Agent Desk alerts. Both outbound calls continue. MaxoTel follows the configured all-busy or timeout route.                                                           |
| Call while an agent is paused or has lost Agent Desk readiness                                       | That agent sees and hears no inbound offer. A new call can reach the agent once the active pause is resumed and Desk readiness is verified.                                  |
| Race a MaxoTel offer with manual and automatic outbound starts                                       | Manual start can win before inbound acceptance. Automatic outbound waits behind a pending offer. At most one interactive call owns the slot.                                 |
| Ignore an offer, then receive a provider reoffer and a new call from the same caller                 | MaxoTel can route to the other agent. A reliably correlated repeat stays suppressed for the first agent. The new call may be offered.                                        |
| Ring both agents and accept on one                                                                   | The other agent's offer and ringtone clear. History records cancellation or a verified answer elsewhere. The cancellation is not a missed call.                              |
| Lose one MaxoTel extension registration                                                              | Operators can identify the unavailable extension. The other mapped agent and the existing outbound path still work.                                                          |
| Let the call go unanswered                                                                           | MaxoTel follows the configured route to voicemail. A message can be left and retrieved in MaxoTel. The MaxoTel queue report shows how the call ended.                        |
| Run an ordinary outbound campaign call                                                               | The existing outbound SIP trunk and Agent Desk flow complete the call and report its outcome.                                                                                |

Confirm the customer plan supports the proposed endpoint configuration before
placing provider test calls. Collect MaxoTel routing evidence, SIP responses,
and the Agent Desk and Call History results for the same test calls. MaxoTel's
[queue guide](https://www.maxo.com.au/support/my-account-portal/portal-overview/portal-guide--queues)
describes queue settings. The
[usage policy](https://www.maxo.com.au/support/policies/usage-policy) describes
restrictions that vary by plan.

## Activation and rollback

Before enabling the test DID, record its previous MaxoTel destination and verify
the two extension registrations. Enable only the pilot mappings and the test
route. Show registration health per extension to operators. If one extension
loses registration, mark that extension unavailable for new inbound delivery
without disabling other mappings or outbound calls.

If the test route fails to reach a free agent or the configured voicemail,
restore the prior destination for the test DID in MaxoTel and verify that route
with a test call. Disable the affected Dialler mappings for new offers as needed.
Let active calls finish and let exact call-leg cleanup release their slots.
Resume expansion after the failed scenario passes on the test route. Add new
agents through the Dialler UI and expand queues and DIDs in tested cohorts in MaxoTel.

## Provider validation

- Confirm the customer plan allows the proposed registration pattern.
- Verify which SIP responses preserve queue distribution and voicemail on the
  test route. Check ring groups and direct extensions separately before expanding
  to those routes.
- Capture which authenticated signaling values identify the original DID,
  MaxoTel queue, and provider call across recipient attempts. Use only confirmed
  values in Dialler history and in repeat-offer logic.
