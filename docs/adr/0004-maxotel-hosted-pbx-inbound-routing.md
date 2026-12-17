# ADR 0004 - MaxoTel Hosted PBX Owns Inbound Routing for the MaxoTel Integration

## Status

Inbound routing ownership accepted on 2026-12-11. The pilot design is recorded
below. Staging PR #21 verified the legacy-provisioned Ring All route for
extensions 802 and 804. The managed-provisioning cutover has its own acceptance
in the [extension management runbook](../runbooks/maxotel-extension-management.md).

## Decision

MaxoTel Hosted PBX owns inbound number routing, IVR, business hours, ring
groups, call queues, and voicemail for the MaxoTel integration. MaxoTel routes
calls to a dedicated SIP extension assigned to each participating Dialler
agent. Agents answer in Agent Desk. Outbound campaigns keep the existing
backend-controlled calling path defined in [ADR 0001](0001-initial-architecture.md).

For the pilot, FreeSWITCH registers the dedicated MaxoTel extensions using
server-owned credentials, subject to MaxoTel supporting this configuration on
the customer plan. Agent Desk keeps its existing FreeSWITCH connection. The
Dialler uses the same server-side agent availability rules and interactive call
slot for MaxoTel offers and Dialler calls. Managed provisioning keeps each
assignment and encrypted SIP password in PostgreSQL. FreeSWITCH applies changes
to individual gateways on the existing external Sofia profile. The existing
browser media endpoint and MaxoTel routing ownership continue to apply.

## Rationale

The customer manages its inbound call flows in MaxoTel. Using each agent's
extension preserves MaxoTel's assignment and fallback rules. Sending calls
through a shared Dialler inbound number would give the Dialler responsibility
for selecting an agent and would require coordinating queue settings across
both systems.

## Consequences

An agent occupied by a Dialler outbound call cannot receive a second call in
Agent Desk. MaxoTel may attempt delivery to that agent's extension if the
Dialler can decline it before alerting the agent and MaxoTel continues routing
according to the configured inbound route. The
[pilot plan](../maxotel-hosted-pbx-pilot.md) defines the acceptance checks.
