import { useMemo, useState, type FormEvent } from "react"
import type { Actor, Clinician, Patient, Report, SchemeRequest, SchemeState } from "../../shared/api"
import { ClinicianSelect } from "../components/ClinicianSelect"
import { PatientPicker } from "../components/PatientPicker"
import { Badge, Button, ConfirmDialog, DefinitionList, Empty, ErrorNote, Field, InfoNote, Loading, useToast } from "../components/ui"
import { api } from "../lib/api"
import { useClinicians } from "../lib/clinicians"
import { schemeState, shortId } from "../lib/format"
import { useAction, useLoad, useNow, useShortcuts } from "../lib/hooks"
import { formatCivilDate, isoToPracticeLocal, practiceDateTime, practiceLocalToIso } from "../lib/time"

const CATEGORY: Record<SchemeRequest["category"], string> = {
  authorisation: "Pre-authorisation",
  benefit: "Benefit application",
  claim: "Claim query",
  appeal: "Appeal",
}

const PROGRESS: SchemeState[] = ["received", "verified", "awaiting_approval", "ready", "sent", "acknowledged", "resolved"]

const TERMINAL: SchemeState[] = ["resolved", "withdrawn"]

export function SchemeWorkspace({ actor }: { actor: Actor }) {
  const loaded = useLoad(() => api.scheme(), [])
  const clinicians = useClinicians()
  const isClinician = actor.roles.includes("clinician")
  const isSender = actor.roles.includes("sender")
  const isBilling = actor.roles.includes("billing")
  const canIntake = isSender || isBilling
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const now = useNow(60000)
  const names = useMemo(() => new Map((clinicians.data ?? []).map((c) => [c.id, c.name])), [clinicians.data])
  const [patientLabels, setPatientLabels] = useState<Map<string, string>>(new Map())

  const requests = [...(loaded.data?.requests ?? [])].sort(
    (a, b) => Number(TERMINAL.includes(a.state)) - Number(TERMINAL.includes(b.state)) || a.dueAt.localeCompare(b.dueAt),
  )
  const selected = requests.find((r) => r.id === selectedId) ?? null
  const patientLabel = (id: string) => patientLabels.get(id) ?? `Patient record ${shortId(id)}`

  useShortcuts({
    r: () => void loaded.reload(),
    n: () => canIntake && setCreating(true),
    j: () => step(1),
    k: () => step(-1),
  })
  function step(delta: number) {
    if (!requests.length) return
    const i = requests.findIndex((r) => r.id === selectedId)
    const next = requests[Math.min(Math.max(i + delta, 0), requests.length - 1)]!
    setCreating(false)
    setSelectedId(next.id)
    document.getElementById(`sch-${next.id}`)?.focus()
  }

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Scheme requests</h1>
          <p className="muted">
            Medical-aid requests for more information. Responses go through the mock scheme channel only. Each approved response is bound to
            one recipient and its exact attachment.
          </p>
        </div>
        <div className="row-actions">
          <Button size="sm" onClick={() => void loaded.reload()} pending={loaded.loading} shortcut="r">
            Refresh
          </Button>
          {canIntake ? (
            <Button size="sm" variant="primary" onClick={() => setCreating(true)} shortcut="n">
              Log a request
            </Button>
          ) : null}
        </div>
      </header>
      {!loaded.data ? (
        loaded.error ? (
          <ErrorNote error={loaded.error} />
        ) : (
          <Loading label="Loading scheme requests" />
        )
      ) : (
        <div className="split">
          {requests.length === 0 ? (
            <Empty title="No scheme requests">{canIntake ? "Log a request when a medical aid asks for information." : "Requests routed to you appear here."}</Empty>
          ) : (
            <ul className="worklist" aria-label="Scheme requests">
              {requests.map((r) => {
                const s = schemeState[r.state]
                const overdue = !TERMINAL.includes(r.state) && new Date(r.dueAt).getTime() < now
                return (
                  <li key={r.id}>
                    <button
                      id={`sch-${r.id}`}
                      type="button"
                      className={`work-row ${r.id === selectedId && !creating ? "is-selected" : ""}`}
                      aria-current={r.id === selectedId ? "true" : undefined}
                      onClick={() => {
                        setCreating(false)
                        setSelectedId(r.id)
                      }}
                    >
                      <span className="work-main">
                        <strong>{r.title}</strong>
                        <span className="muted small">
                          {CATEGORY[r.category]}, {r.reference}, {r.patientName ?? patientLabel(r.patientId)}
                        </span>
                        <span className="work-next">Due {practiceDateTime(r.dueAt)}</span>
                      </span>
                      <span className="work-badges">
                        {overdue ? <Badge tone="alert">Overdue</Badge> : null}
                        <Badge tone={s.tone}>{s.label}</Badge>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {creating && canIntake ? (
            <CreateRequest
              onCancel={() => setCreating(false)}
              onCreated={async (r, patient) => {
                setPatientLabels((m) => new Map(m).set(patient.id, `${patient.firstName} ${patient.lastName}`))
                setCreating(false)
                setSelectedId(r.id)
                await loaded.reload()
              }}
            />
          ) : selected ? (
            <RequestDetail
              key={`${selected.id}-${selected.state}-${selected.responseRevision ?? 0}`}
              request={selected}
              actor={actor}
              clinicians={clinicians.data}
              names={names}
              patientLabel={selected.patientName ?? patientLabel(selected.patientId)}
              onChanged={loaded.reload}
            />
          ) : (
            <div className="detail">
              <Empty title="Select a request">See its deadline, the response and the next step.</Empty>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function Progress({ state }: { state: SchemeState }) {
  if (state === "withdrawn") return <InfoNote>This request was withdrawn.</InfoNote>
  const at = state === "uncertain" ? PROGRESS.indexOf("sent") : PROGRESS.indexOf(state)
  return (
    <ol className="progress" aria-label="Request progress">
      {PROGRESS.map((s, i) => (
        <li key={s} className={i < at ? "is-done" : i === at ? "is-current" : ""} aria-current={i === at ? "step" : undefined}>
          {s === "sent" && state === "uncertain" ? "Send uncertain" : schemeState[s].label.split(",")[0]}
        </li>
      ))}
    </ol>
  )
}

function RequestDetail({
  request: r,
  actor,
  clinicians,
  names,
  patientLabel,
  onChanged,
}: {
  request: SchemeRequest
  actor: Actor
  clinicians: Clinician[] | null
  names: Map<string, string>
  patientLabel: string
  onChanged: () => Promise<void>
}) {
  const isSender = actor.roles.includes("sender")
  const canRoute = isSender || actor.roles.includes("billing")
  const isAssignedClinician = actor.roles.includes("clinician") && r.clinicianId === actor.userId
  const response = r.response
  const revision = r.responseRevision ?? response?.revision
  const terminal = TERMINAL.includes(r.state)
  const [rerouting, setRerouting] = useState(false)
  const [confirmWithdraw, setConfirmWithdraw] = useState(false)
  const action = useAction()
  const toast = useToast()

  const withdraw = async () => {
    if (!revision) return
    const done = await action.run("withdraw", () => api.reconcileScheme(r.id, { revision, withdraw: true }))
    setConfirmWithdraw(false)
    if (done) {
      toast("Request withdrawn")
      await onChanged()
    }
  }

  return (
    <section className="detail" aria-labelledby="sch-title">
      <header className="detail-head">
        <div>
          <h2 id="sch-title">{r.title}</h2>
          <p className="muted">
            {CATEGORY[r.category]} {r.reference} for {patientLabel}
          </p>
        </div>
        <Badge tone={schemeState[r.state].tone}>{schemeState[r.state].label}</Badge>
      </header>
      <Progress state={r.state} />
      <DefinitionList
        items={[
          ["Recipient", r.recipient],
          ["Deadline", practiceDateTime(r.dueAt)],
          ["Clinician", r.clinicianId ? (names.get(r.clinicianId) ?? `Clinician ${shortId(r.clinicianId)}`) : "Not routed yet"],
          ["Scheme receipt", r.receiptReference ?? "None yet"],
          ["Decision", r.decision ?? "None yet"],
        ]}
      />
      {response === undefined ? (
        <InfoNote>
          <p>The response content is restricted to the clinician and the authorised sender.</p>
        </InfoNote>
      ) : response ? (
        <div className="response">
          <h3>
            Response revision {response.revision}
            {response.approvedAt ? <Badge tone="done">Approved {practiceDateTime(response.approvedAt)}</Badge> : <Badge tone="waiting">Not approved</Badge>}
          </h3>
          <p className="muted small">
            For {response.recipient}
            {response.reportId && response.reportRevision
              ? <> with <a href={api.reportFileUrl(response.reportId, response.reportRevision)}>report revision {response.reportRevision}</a></>
              : ", no attachment"}
            {response.authority ? `. Authority: ${response.authority}` : ""}
          </p>
          <pre className="note-text">{response.body}</pre>
        </div>
      ) : null}

      {canRoute && (r.state === "received" || rerouting) ? (
        <Verify request={r} clinicians={clinicians} onDone={onChanged} onCancel={rerouting ? () => setRerouting(false) : undefined} />
      ) : null}

      {isAssignedClinician && (r.state === "verified" || r.state === "awaiting_approval") ? (
        <ResponseEditor request={r} onDone={onChanged} />
      ) : null}

      {canRoute && revision ? <SenderActions request={r} revision={revision} allowSend={isSender} onDone={onChanged} /> : null}

      {canRoute && !terminal && r.state !== "received" && !rerouting ? (
        <div className="row-actions">
          <Button size="sm" onClick={() => setRerouting(true)}>
            Change recipient or clinician
          </Button>
          {isSender && revision ? (
            <Button size="sm" variant="danger" onClick={() => setConfirmWithdraw(true)}>
              Withdraw request
            </Button>
          ) : null}
        </div>
      ) : null}
      {canRoute && ["verified", "awaiting_approval"].includes(r.state) ? (
        <p className="muted small">Waiting for the clinician to write and approve the response.</p>
      ) : null}
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <ConfirmDialog
        open={confirmWithdraw}
        title="Withdraw this request?"
        confirmLabel="Withdraw"
        danger
        pending={action.pending === "withdraw"}
        onConfirm={() => void withdraw()}
        onCancel={() => setConfirmWithdraw(false)}
      >
        <p>Nothing further will be sent for {r.reference}. The history is kept.</p>
      </ConfirmDialog>
    </section>
  )
}

function Verify({
  request,
  clinicians,
  onDone,
  onCancel,
}: {
  request: SchemeRequest
  clinicians: Clinician[] | null
  onDone: () => Promise<void>
  onCancel?: () => void
}) {
  const [clinicianId, setClinicianId] = useState(request.clinicianId ?? "")
  const [recipient, setRecipient] = useState(request.recipient)
  const action = useAction()
  const toast = useToast()
  const changing = request.state !== "received"
  const recipientChanged = recipient.trim() !== request.recipient
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const done = await action.run("verify", () => api.verifyScheme(request.id, { clinicianId, recipient: recipient.trim() }))
    if (done) {
      toast(changing ? "Routing updated" : "Request verified and routed to the clinician")
      await onDone()
    }
  }
  return (
    <form className="action-block" onSubmit={submit}>
      <h3>{changing ? "Change routing" : "Verify and route"}</h3>
      <p className="muted small">
        Check the request really comes from the scheme, matches this patient and claim, and that the recipient address is the scheme's
        verified channel.
      </p>
      <Field label="Verified recipient">{(id) => <input id={id} required value={recipient} onChange={(e) => setRecipient(e.target.value)} />}</Field>
      <ClinicianSelect clinicians={clinicians} value={clinicianId} onChange={setClinicianId} label="Clinician to answer" />
      {changing && recipientChanged ? (
        <InfoNote tone="warn">
          <p>Changing the recipient cancels the current approval. The clinician must approve the response again.</p>
        </InfoNote>
      ) : null}
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <div className="row-actions">
        {onCancel ? <Button onClick={onCancel}>Cancel</Button> : null}
        <Button type="submit" variant="primary" pending={action.pending === "verify"} disabled={!clinicianId || !recipient.trim()}>
          {changing ? "Save routing" : "Mark verified"}
        </Button>
      </div>
    </form>
  )
}

function ResponseEditor({ request, onDone }: { request: SchemeRequest; onDone: () => Promise<void> }) {
  const current = request.response ?? null
  const [body, setBody] = useState(current?.body ?? "")
  const [reportKey, setReportKey] = useState(current?.reportId ? `${current.reportId}:${current.reportRevision}` : "")
  const [authority, setAuthority] = useState(current?.authority ?? "")
  const reports = useLoad(() => api.reports(), [])
  const candidates: Report[] = (reports.data?.reports ?? []).filter((r) => r.patientId === request.patientId && r.hasFile)
  const action = useAction()
  const toast = useToast()
  const dirty =
    body !== (current?.body ?? "") ||
    reportKey !== (current?.reportId ? `${current.reportId}:${current.reportRevision}` : "") ||
    authority !== (current?.authority ?? "")

  const save = async (e: FormEvent) => {
    e.preventDefault()
    const [reportId, reportRevision] = reportKey ? reportKey.split(":") : []
    const done = await action.run("save", () =>
      api.saveSchemeResponse(request.id, {
        revision: current?.revision ?? null,
        body,
        ...(reportId ? { reportId, reportRevision: Number(reportRevision) } : {}),
        ...(authority.trim() ? { authority: authority.trim() } : {}),
      }),
    )
    if (done) {
      toast(`Response saved as revision ${done.response?.revision ?? ""}`.trim())
      await onDone()
    }
  }
  const approve = async () => {
    if (!current) return
    const done = await action.run("approve", () => api.approveScheme(request.id, current.revision))
    if (done) {
      toast(`Revision ${current.revision} approved for ${request.recipient}`)
      await onDone()
    }
  }

  return (
    <form className="action-block" onSubmit={save}>
      <h3>Clinical response</h3>
      <p className="muted small">Include only what the scheme needs for this request. You approve this exact text and attachment.</p>
      <Field label="Response">{(id) => <textarea id={id} rows={8} required value={body} onChange={(e) => setBody(e.target.value)} />}</Field>
      <Field label="Attachment (optional)" hint="One report from this patient's file, at a specific revision.">
        {(id, d) => (
          <select id={id} aria-describedby={d} value={reportKey} onChange={(e) => setReportKey(e.target.value)}>
            <option value="">No attachment</option>
            {candidates.map((r) => (
              <option key={`${r.id}:${r.revision}`} value={`${r.id}:${r.revision}`}>
                {r.title}, {formatCivilDate(r.reportDate)}, revision {r.revision}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field label="Disclosure authority" hint="Required before approval. Use the documented authority reference.">
        {(id, d) => <input id={id} aria-describedby={d} value={authority} onChange={(e) => setAuthority(e.target.value)} />}
      </Field>
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <div className="row-actions">
        <Button type="submit" pending={action.pending === "save"} disabled={!dirty || !body.trim()}>
          Save response
        </Button>
        <Button
          variant="primary"
          onClick={approve}
          pending={action.pending === "approve"}
          disabled={!current?.authority || dirty || Boolean(current.approvedAt)}
          title={dirty ? "Save the response first" : undefined}
        >
          {current ? `Approve revision ${current.revision}` : "Approve"}
        </Button>
      </div>
    </form>
  )
}

function SenderActions({ request: r, revision, allowSend, onDone }: {
  request: SchemeRequest; revision: number; allowSend: boolean; onDone: () => Promise<void>
}) {
  const [receipt, setReceipt] = useState("")
  const [decision, setDecision] = useState("")
  const action = useAction()
  const toast = useToast()

  const run = async (key: string, work: () => Promise<SchemeRequest>, message: string) => {
    const done = await action.run(key, work)
    if (done) {
      toast(message)
      setReceipt("")
      setDecision("")
      await onDone()
    }
  }

  if (r.state === "ready") {
    if (!allowSend) return null
    return (
      <div className="action-block">
        <h3>Send through the mock scheme channel</h3>
        <p className="muted small">
          Sends approved revision {revision} to {r.recipient}. If the channel does not confirm delivery, record it as uncertain and reconcile
          before trying again.
        </p>
        <div className="row-actions">
          <Button
            variant="primary"
            pending={action.pending === "sent"}
            onClick={() => void run("sent", () => api.sendScheme(r.id, { revision, outcome: "sent" }), "Response sent")}
          >
            Send response
          </Button>
          <Button
            pending={action.pending === "uncertain"}
            onClick={() => void run("uncertain", () => api.sendScheme(r.id, { revision, outcome: "uncertain" }), "Send recorded as uncertain")}
          >
            Sent, delivery not confirmed
          </Button>
        </div>
        <ErrorNote error={action.error} onDismiss={action.clear} />
      </div>
    )
  }

  if (r.state === "uncertain" || r.state === "sent") {
    return (
      <form
        className="action-block"
        onSubmit={(e) => {
          e.preventDefault()
          void run("receipt", () => api.reconcileScheme(r.id, { revision, receiptReference: receipt.trim() }), "Receipt recorded")
        }}
      >
        <h3>{r.state === "uncertain" ? "Reconcile the uncertain send" : "Record the scheme's receipt"}</h3>
        {r.state === "uncertain" ? (
          <p className="muted small">Check with the scheme whether revision {revision} arrived. Record their receipt, or reopen to send again.</p>
        ) : null}
        <Field label="Scheme receipt reference">{(id) => <input id={id} required value={receipt} onChange={(e) => setReceipt(e.target.value)} />}</Field>
        <ErrorNote error={action.error} onDismiss={action.clear} />
        <div className="row-actions">
          {r.state === "uncertain" ? (
            <Button
              pending={action.pending === "reopen"}
              onClick={() => void run("reopen", () => api.reconcileScheme(r.id, { revision, reopen: true }), "Reopened. The response can be sent again")}
            >
              Not received, reopen to resend
            </Button>
          ) : null}
          <Button type="submit" variant="primary" pending={action.pending === "receipt"} disabled={!receipt.trim()}>
            Record receipt
          </Button>
        </div>
      </form>
    )
  }

  if (r.state === "acknowledged") {
    return (
      <form
        className="action-block"
        onSubmit={(e) => {
          e.preventDefault()
          void run("decision", () => api.reconcileScheme(r.id, { revision, decision: decision.trim() }), "Decision recorded")
        }}
      >
        <h3>Record the scheme's decision</h3>
        <p className="muted small">The receipt only shows they have it. Record the decision separately when it arrives.</p>
        <Field label="Decision">{(id) => <input id={id} required value={decision} onChange={(e) => setDecision(e.target.value)} />}</Field>
        <ErrorNote error={action.error} onDismiss={action.clear} />
        <div className="row-actions">
          <Button
            pending={action.pending === "reopen"}
            onClick={() => void run("reopen", () => api.reconcileScheme(r.id, { revision, reopen: true }), "Reopened for more information")}
          >
            Scheme asked for more, reopen
          </Button>
          <Button type="submit" variant="primary" pending={action.pending === "decision"} disabled={!decision.trim()}>
            Record decision
          </Button>
        </div>
      </form>
    )
  }
  return null
}

function CreateRequest({ onCreated, onCancel }: { onCreated: (r: SchemeRequest, p: Patient) => Promise<void>; onCancel: () => void }) {
  const [patient, setPatient] = useState<Patient | null>(null)
  const [reference, setReference] = useState("")
  const [title, setTitle] = useState("")
  const [category, setCategory] = useState<SchemeRequest["category"]>("authorisation")
  const [recipient, setRecipient] = useState("")
  const [due, setDue] = useState(isoToPracticeLocal(new Date(Date.now() + 5 * 86400000).toISOString()))
  const action = useAction()
  const toast = useToast()
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!patient) return
    const done = await action.run("create", () =>
      api.createScheme({ patientId: patient.id, reference: reference.trim(), title: title.trim(), category, recipient: recipient.trim(), dueAt: practiceLocalToIso(due) }),
    )
    if (done) {
      toast(`Logged ${done.reference}`)
      await onCreated(done, patient)
    }
  }
  return (
    <form className="detail stack" onSubmit={submit} aria-labelledby="new-sch-title">
      <h2 id="new-sch-title" className="panel-title">
        Log a scheme request
      </h2>
      <PatientPicker value={patient} onChange={setPatient} allowRegister={false} autoFocus />
      <div className="grid-2">
        <Field label="Scheme reference">{(id) => <input id={id} required value={reference} onChange={(e) => setReference(e.target.value)} placeholder="AUTH-000123" />}</Field>
        <Field label="Request type">
          {(id) => (
            <select id={id} value={category} onChange={(e) => setCategory(e.target.value as SchemeRequest["category"])}>
              {Object.entries(CATEGORY).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <Field label="What the scheme is asking for">{(id) => <input id={id} required value={title} onChange={(e) => setTitle(e.target.value)} />}</Field>
      <div className="grid-2">
        <Field label="Recipient as stated in the request">{(id) => <input id={id} required value={recipient} onChange={(e) => setRecipient(e.target.value)} />}</Field>
        <Field label="Reply deadline">{(id) => <input id={id} type="datetime-local" required value={due} onChange={(e) => setDue(e.target.value)} />}</Field>
      </div>
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <div className="row-actions">
        <Button onClick={onCancel}>Cancel</Button>
        <Button type="submit" variant="primary" pending={action.pending === "create"} disabled={!patient}>
          Log request
        </Button>
      </div>
    </form>
  )
}
