# Outbound Dialler

Outbound Dialler runs outbound campaigns and lets agents handle inbound calls in
Agent Desk.

## Language

**Agent Desk**

The Dialler workspace where agents place and answer calls.

**MaxoTel agent extension**

The dedicated SIP extension in MaxoTel Hosted PBX assigned to one Dialler agent
for inbound calls routed by MaxoTel. In managed mode, the Dialler administrator
assigns and enables it in **Inbound routing → MaxoTel Hosted PBX**. Its SIP
registration is observed separately from the saved assignment.

**Dialler inbound queue**

A queue owned by the Dialler that uses Dialler eligibility rules to select
agents for an inbound call.

**MaxoTel queue**

A queue owned by MaxoTel Hosted PBX that uses its configured routing rules to
select extensions or other destinations for an inbound call.

**MaxoTel inbound route**

A path configured in MaxoTel Hosted PBX from a public phone number (DID) to a
destination such as a **MaxoTel queue**, ring group, or **MaxoTel agent extension**.

**Inbound offer**

An incoming call presented to a specific agent in **Agent Desk** for manual
acceptance.

**Agent availability**

An agent's ability to receive a new **Inbound offer** while present, ready, off
pause, and free of any conflicting call.
