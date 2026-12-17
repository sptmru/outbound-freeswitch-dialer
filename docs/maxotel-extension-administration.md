# Manage MaxoTel Hosted PBX extensions

Use this page after your deployment owner enables MaxoTel management in the Dialler. Each agent can have one dedicated extension. The Dialler can store up to 40 extensions, including disabled entries and entries awaiting deletion.

## Connect an agent

1. In the Dialler, open **Settings → Users** and create a user with the **agent** role. Make sure the user is active.
2. In the MaxoTel My Account Portal, create an extension or edit an existing dedicated extension. Copy its extension number, **Register Username** and **Password** using the provider's setup details. Ask the deployment owner to verify the SIP proxy if it differs from the one already configured. [MaxoTel extension guide](https://www.maxo.com.au/support/my-account-portal/portal-overview/portal-guide--pbx-extensions-and-sip-trunks)
3. In the Dialler, go to **Inbound routing → MaxoTel Hosted PBX** and select **Add extension**. Enter the extension number, SIP username and password. Select the agent by name and email, leave **Enabled** checked and select **Save extension**. Agents with another assignment are excluded from the list.
4. Wait for **Applied** and **Registered** on the row. **Applied** means FreeSWITCH loaded the gateway. **Registered** means FreeSWITCH observed successful SIP registration. Use **Check registration** to request a fresh check.
5. In MaxoTel, add the registered extension to the intended queue according to the provider's queue guide. Verify the queue's fallback and voicemail destinations. [MaxoTel queue guide](https://www.maxo.com.au/support/my-account-portal/portal-overview/portal-guide--queues)
6. Ask the agent to sign in to Agent Desk, connect the phone and resume calling. Use an approved test route to verify the offer, manual **Accept**, two-way audio and normal hangup.

The **Users** list links to the extension's status and controls. Use the search field in **MaxoTel Hosted PBX** to find an extension by number, agent name or email.

## Change an extension

| Action                 | Result                                                                                                                                                                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Edit**               | Change the SIP username, replace the password or assign another active agent. Leave **New SIP password** blank to keep the current password. Reassignment sends new offers to the selected agent and clears the previous agent's pending offer. |
| **Disable**            | Stops new offers. Pending offers close, and connected calls can finish. The credentials remain stored so **Enable** can restore delivery.                                                                                                       |
| **Enable**             | Starts registration again. Verify **Registered** before relying on delivery.                                                                                                                                                                    |
| **Check registration** | Requests a fresh FreeSWITCH observation and updates **Last checked**.                                                                                                                                                                           |
| **Re-register**        | Replaces the registration for the selected extension. If it has an open call, configuration waits for call cleanup.                                                                                                                             |
| **Delete**             | Stops new offers and clears the saved password. Confirm the extension and agent in the dialog. After call cleanup, registration and configuration are removed. Call History retains the original extension and recipient.                       |

To change the extension number, delete the existing entry and wait for it to disappear, then add the replacement. Remove or replace the old queue member in MaxoTel as appropriate. If you deactivate an agent or change their role away from **agent**, the Dialler disables their extension. An administrator can enable it again after restoring an active agent assignment.

## Resolve a failed registration

- **Registration failed** means the gateway is loaded and FreeSWITCH has no successful registration to report. Reopen the setup details in MaxoTel and compare the username and proxy. Verify that the extension is enabled there and dedicated to this Dialler. To correct or rotate credentials, select **Edit**, enter the new credentials and save. Wait for **Registered** before routing calls to it.
- **Waiting for call** means the Dialler is preserving an open call while the update waits. The operation continues after call cleanup.
- **Apply failed** or **FreeSWITCH is unavailable** means the Dialler could not verify the current gateway configuration. It retries in the background. Use **Check registration** after service recovers. If the error persists, share the extension number, last check time and displayed message with the deployment owner.
- If someone updated the row while the form was open, refresh the list and reopen **Edit**. If the request timed out, retry the same action or refresh to see whether it completed.

Keep passwords out of support messages, screenshots and browser captures.
