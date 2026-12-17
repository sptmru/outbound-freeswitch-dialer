import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  MaxotelDiagnostic,
  MaxotelExtension,
  MaxotelExtensionsResponse,
  MaxotelMutationResponse
} from "@outbound-dialer/shared";
import { apiFetch } from "../../api";
import { getErrorMessage } from "../../lib/errors";

const endpoint = "/admin/maxotel/extensions";
export const fetchMaxotelExtensions = () => apiFetch<MaxotelExtensionsResponse>(endpoint);
export function maxotelRegistrationLabel(extension: MaxotelExtension) {
  if (extension.deleting) return "Deleting";
  if (extension.enabled === false) return "Disabled";
  return sipRegistrationLabel(extension);
}
function sipRegistrationLabel(extension: MaxotelExtension) {
  if (extension.state === "registered") return "Registered";
  if (extension.state === "unregistered") return "Unregistered";
  return "Status unavailable";
}

const diagnostics: Record<MaxotelDiagnostic, string> = {
  active_call: "Waiting for the current call to finish.",
  switch_unavailable: "FreeSWITCH is unavailable. The Dialler will retry.",
  configuration_failed: "Could not apply the gateway configuration. The Dialler will retry.",
  registration_failed: "Registration failed. Check the SIP username and password in MaxoTel.",
  registration_pending: "Waiting for MaxoTel to confirm registration."
};
const applyLabels = {
  pending: "Pending",
  deferred: "Waiting for call",
  applied: "Applied",
  error: "Apply failed"
};

export function MaxotelExtensions() {
  const section = useRef<HTMLElement>(null);
  const request = useRef(0);
  const actionKeys = useRef(new Map<string, string>());
  const [data, setData] = useState<MaxotelExtensionsResponse | null>(null);
  const [query, setQuery] = useState(
    () => new URLSearchParams(location.search).get("maxotelExtension") ?? ""
  );
  const [status, setStatus] = useState("all");
  const [editing, setEditing] = useState<MaxotelExtension | "new" | null>(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState<{ id: string; checkedAt?: string | null } | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loadError, setLoadError] = useState("");

  async function refresh() {
    const revision = ++request.current;
    try {
      const result = await fetchMaxotelExtensions();
      if (revision !== request.current) return;
      setData(result);
      setLoadError("");
    } catch (failure) {
      if (revision === request.current) setLoadError(getErrorMessage(failure, "Could not load extensions."));
    }
  }

  useEffect(() => {
    void refresh();
    return () => {
      request.current++;
    };
  }, []);
  const managed = data?.mode === "managed";
  useEffect(() => {
    if (!managed) return;
    const timer = window.setInterval(() => void refresh(), 2500);
    return () => window.clearInterval(timer);
  }, [managed]);
  useEffect(() => {
    if (location.hash === "#maxotel-hosted-pbx") section.current?.scrollIntoView();
  }, []);
  useEffect(() => {
    if (checking && data) {
      const row = data.extensions.find((extension) => extension.id === checking.id);
      if (!row || row.checkedAt !== checking.checkedAt) setChecking(null);
    }
  }, [data, checking]);
  useEffect(() => {
    if (!checking) return;
    const timer = window.setTimeout(() => setChecking(null), 15_000);
    return () => window.clearTimeout(timer);
  }, [checking]);

  async function mutate(
    method: string,
    suffix: string,
    body: object,
    success: string,
    onSuccess?: (result: MaxotelMutationResponse) => void
  ) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await apiFetch<MaxotelMutationResponse>(endpoint + suffix, {
        method,
        body: JSON.stringify(body)
      });
      setNotice(success);
      onSuccess?.(result);
      await refresh();
    } catch (failure) {
      setError(getErrorMessage(failure, "Could not save the extension. Retry the request."));
    } finally {
      setBusy(false);
    }
  }

  function act(row: MaxotelExtension, action: "check" | "reregister" | "delete" | "toggle") {
    const agent = row.agent?.name ?? "unassigned agent";
    if (
      action === "delete" &&
      !window.confirm(
        `Delete extension ${row.extension} assigned to ${agent}? New calls will stop. The Dialler will remove the registration after any current call ends. Call history will be retained.`
      )
    )
      return;
    if (
      action === "toggle" &&
      row.enabled &&
      !window.confirm(
        `Disable extension ${row.extension} for ${agent}? New offers will stop and any connected call can finish.`
      )
    )
      return;
    const key = `${row.id}/${row.revision}/${action}`;
    const idempotencyKey = actionKeys.current.get(key) ?? crypto.randomUUID();
    actionKeys.current.set(key, idempotencyKey);
    const suffix = `/${row.id}`;
    const body = { idempotencyKey, expectedRevision: row.revision };
    const accepted = () => {
      actionKeys.current.delete(key);
    };
    if (action === "toggle")
      return void mutate(
        "PATCH",
        suffix,
        { ...body, enabled: !row.enabled },
        "Extension settings saved.",
        accepted
      );
    if (action === "delete") return void mutate("DELETE", suffix, body, "Removal requested.", accepted);
    void mutate(
      "POST",
      `${suffix}/${action}`,
      body,
      action === "check" ? "Registration check requested." : "Re-registration requested.",
      () => {
        accepted();
        if (action === "check" && row.id) setChecking({ id: row.id, checkedAt: row.checkedAt });
      }
    );
  }

  const extensions = data?.extensions ?? [];
  const visible = extensions.filter((row) => {
    const name = `${row.extension} ${row.agent?.name ?? ""} ${row.agent?.email ?? ""}`.toLowerCase();
    return (
      name.includes(query.trim().toLowerCase()) &&
      (status === "all" ||
        (status === "disabled" ? row.enabled === false : row.enabled !== false && row.state === status))
    );
  });
  const registered = extensions.filter((row) => row.enabled !== false && row.state === "registered").length;
  const disabled = extensions.filter((row) => row.enabled === false).length;
  const atLimit = data && extensions.length >= data.limit;

  return (
    <section
      className="panel maxotel-admin"
      id="maxotel-hosted-pbx"
      aria-labelledby="maxotel-heading"
      ref={section}
    >
      <div className="surface-heading">
        <h3 id="maxotel-heading">MaxoTel Hosted PBX</h3>
        <p>Connect an existing MaxoTel extension to a Dialler agent.</p>
      </div>
      {!data && !loadError && <p role="status">Loading extensions…</p>}
      {loadError && (
        <p role="alert" className="form-error">
          {loadError}
        </p>
      )}
      {data?.mode === "disabled" && (
        <p>MaxoTel integration is disabled. Your deployment owner can enable it.</p>
      )}
      {data?.mode === "legacy" && (
        <p>Your deployment owner can migrate these extensions to enable editing here.</p>
      )}
      <div className="inbound-toolbar">
        {managed && (
          <button
            className="primary-action"
            type="button"
            disabled={busy || Boolean(atLimit)}
            onClick={() => {
              setError("");
              setEditing("new");
            }}
          >
            Add extension
          </button>
        )}
        <button type="button" disabled={busy} onClick={() => void refresh()}>
          Check MaxoTel registrations
        </button>
      </div>
      {data?.enabled && (
        <>
          <p>
            {extensions.length} of {data.limit} extensions · {registered} registered · {disabled} disabled ·{" "}
            {extensions.length - registered - disabled} need attention
          </p>
          <div className="inbound-toolbar">
            <label>
              Search extensions or agents
              <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
            </label>
            <label>
              Registration status
              <select value={status} onChange={(event) => setStatus(event.target.value)}>
                <option value="all">All statuses</option>
                <option value="registered">Registered</option>
                <option value="unregistered">Unregistered</option>
                <option value="unknown">Status unavailable</option>
                <option value="disabled">Disabled</option>
              </select>
            </label>
          </div>
        </>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {(busy || notice) && <p role="status">{notice || "Submitting extension settings…"}</p>}
      {editing && data && (
        <ExtensionForm
          key={editing === "new" ? "new" : editing.id}
          row={editing === "new" ? undefined : editing}
          data={data}
          busy={busy}
          close={() => {
            setEditing(null);
            setError("");
          }}
          save={(row, body) =>
            void mutate(
              row ? "PATCH" : "POST",
              row ? `/${row.id}` : "",
              body,
              "Extension settings saved. Check the registration status before adding it to a MaxoTel queue.",
              () => setEditing(null)
            )
          }
        />
      )}
      {data?.enabled &&
        (visible.length ? (
          <div className="maxotel-table">
            <table>
              <thead>
                <tr>
                  <th>Extension</th>
                  <th>Assigned agent</th>
                  <th>Registration</th>
                  <th>Configuration</th>
                  <th>Last checked</th>
                  {managed && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => (
                  <tr key={row.id ?? row.extension}>
                    <th scope="row">{row.extension}</th>
                    <td>
                      {row.agent ? (
                        <>
                          {row.agent.name}
                          <br />
                          <small>{row.agent.email}</small>
                        </>
                      ) : (
                        "Unassigned"
                      )}
                    </td>
                    <td>
                      {sipRegistrationLabel(row)}
                      {row.diagnostic && (
                        <small className="maxotel-diagnostic">{diagnostics[row.diagnostic]}</small>
                      )}
                    </td>
                    <td>
                      {row.deleting ? "Deleting · " : ""}
                      {row.applyState ? applyLabels[row.applyState] : "Deployment managed"}
                      {row.enabled === true ? " · Enabled" : " · Disabled"}
                    </td>
                    <td>
                      {checking && checking.id === row.id
                        ? "Checking…"
                        : row.checkedAt
                          ? new Date(row.checkedAt).toLocaleString()
                          : "—"}
                    </td>
                    {managed && (
                      <td>
                        {!row.deleting && (
                          <div className="row-actions">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setError("");
                                setEditing(row);
                              }}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              disabled={busy || (!row.enabled && !row.agent?.active)}
                              onClick={() => act(row, "toggle")}
                            >
                              {row.enabled ? "Disable" : "Enable"}
                            </button>
                            <button
                              type="button"
                              disabled={busy || checking?.id === row.id}
                              onClick={() => act(row, "check")}
                            >
                              Check registration
                            </button>
                            <button
                              type="button"
                              disabled={busy || !row.enabled}
                              onClick={() => act(row, "reregister")}
                            >
                              Re-register
                            </button>
                            <button type="button" disabled={busy} onClick={() => act(row, "delete")}>
                              Delete
                            </button>
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>{extensions.length ? "No extensions match this search." : "No extensions configured."}</p>
        ))}
    </section>
  );
}

function ExtensionForm({
  row,
  data,
  busy,
  save,
  close
}: {
  row?: MaxotelExtension;
  data: MaxotelExtensionsResponse;
  busy: boolean;
  save: (row: MaxotelExtension | undefined, body: object) => void;
  close: () => void;
}) {
  const key = useRef(crypto.randomUUID());
  const assigned = new Set(data.extensions.filter((item) => item.id !== row?.id).map((item) => item.agentId));
  const agents = data.agents.filter((agent) => !assigned.has(agent.id));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const agentId = String(values.get("agentId"));
    if (
      row?.agentId &&
      row.agentId !== agentId &&
      !window.confirm(
        `Reassign extension ${row.extension}? New calls will go to the selected agent. Any pending offer for the previous agent will close. A connected call can finish.`
      )
    )
      return;
    const body = {
      idempotencyKey: key.current,
      sipUsername: String(values.get("sipUsername")).trim(),
      sipPassword: String(values.get("sipPassword")),
      agentId,
      enabled: values.get("enabled") === "on"
    };
    save(
      row,
      row
        ? { ...body, expectedRevision: row.revision }
        : { ...body, extension: String(values.get("extension")).trim() }
    );
  }

  return (
    <form
      className="maxotel-form"
      onSubmit={submit}
      onChange={() => {
        key.current = crypto.randomUUID();
      }}
    >
      <fieldset disabled={busy}>
        <legend>{row ? `Edit extension ${row.extension}` : "Add MaxoTel extension"}</legend>
        {!row && (
          <label>
            Extension number
            <input name="extension" required pattern="[0-9]{1,12}" inputMode="numeric" />
          </label>
        )}
        <label>
          SIP username
          <input
            name="sipUsername"
            autoComplete="off"
            maxLength={128}
            required
            defaultValue={row?.sipUsername}
          />
        </label>
        <label>
          {row ? "New SIP password" : "SIP password"}
          <input
            name="sipPassword"
            type="password"
            autoComplete="new-password"
            maxLength={256}
            required={!row}
          />
        </label>
        {row && (
          <small>
            Leave the new password blank to keep the current password. To change the extension number, delete
            this entry and add the replacement.
          </small>
        )}
        <label>
          Assigned agent
          <select name="agentId" required defaultValue={row?.agent?.active ? (row.agentId ?? "") : ""}>
            <option value="">Select an agent</option>
            {agents.map((agent) => (
              <option value={agent.id} key={agent.id}>
                {agent.name} ({agent.email})
              </option>
            ))}
          </select>
        </label>
        <small>
          {agents.length
            ? "Each agent can have one extension."
            : "Create or activate an agent in Settings → Users, or free an existing assignment."}
        </small>
        <label className="maxotel-checkbox">
          <input type="checkbox" name="enabled" defaultChecked={row?.enabled ?? true} /> Enabled
        </label>
        <div className="row-actions">
          <button type="submit" className="primary-action">
            Save extension
          </button>
          <button type="button" onClick={close}>
            Cancel
          </button>
        </div>
      </fieldset>
    </form>
  );
}
