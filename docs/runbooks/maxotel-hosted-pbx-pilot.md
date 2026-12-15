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

## Roll back the pilot

Restore the test DID's previous MaxoTel destination and verify it with an
authorized test call before stopping pilot registrations. Allow connected
calls to finish. Set `MAXOTEL_ENABLED=false` and apply the configuration through
the regular deployment process. Leave migration 054 applied so Call History
retains source, caller and outcome. Verify the test DID's restored path, the
admin registration status and an ordinary outbound test through its existing
trunk. The queue and voicemail remain visible in MaxoTel.
