import { useMemo, useRef, useState, type FormEvent } from "react"
import type { Actor, Clinician, ExpectedResult, Patient, Report } from "../../shared/api"
import { ClinicianSelect } from "../components/ClinicianSelect"
import { PatientPicker } from "../components/PatientPicker"
import { Badge, Button, DefinitionList, Empty, ErrorNote, Field, InfoNote, Loading, Tabs, useToast } from "../components/ui"
import { api } from "../lib/api"
import { useClinicians } from "../lib/clinicians"
import { reportStatus, shortId } from "../lib/format"
import { useAction, useLoad, useNow, useShortcuts } from "../lib/hooks"
import { formatCivilDate, isoToPracticeLocal, practiceDateTime, practiceLocalToIso, practiceToday } from "../lib/time"

type Tab = "review" | "followups" | "unmatched" | "upload" | "all" | "expected"

const ACCEPTED_TYPES = ["application/pdf", "image/jpeg", "image/png"]

function defaultDue(hours: number): string {
  return isoToPracticeLocal(new Date(Date.now() + hours * 3600000).toISOString())
}

export function ResultsWorkspace({ actor }: { actor: Actor }) {
  const isClinician = actor.roles.includes("clinician")
  const isIntake = actor.roles.includes("intake")
  const loaded = useLoad(() => api.reports(), [])
  const clinicians = useClinicians()
  const now = useNow(60000)
  const [tab, setTab] = useState<Tab>(isClinician ? "review" : "unmatched")
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [correcting, setCorrecting] = useState<Report | null>(null)

  const reports = loaded.data?.reports ?? []
  const expected = loaded.data?.expected ?? []
  const names = useMemo(() => new Map((clinicians.data ?? []).map((c) => [c.id, c.name])), [clinicians.data])
  const patientNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const r of reports) if (r.patientId && r.patientName) map.set(r.patientId, r.patientName)
    return map
  }, [reports])

  const toReview = reports
    .filter((r) => r.status === "awaiting_review" && r.assigneeId === actor.userId)
    .sort((a, b) => Number(b.critical) - Number(a.critical) || (a.dueAt ?? "").localeCompare(b.dueAt ?? ""))
  const followUps = reports.filter((r) => r.followUp && !r.followUpCompletedAt && r.assigneeId === actor.userId)
  const unmatched = reports.filter((r) => r.status === "unmatched")
  const overdueExpected = expected.filter((e) => !e.reportId && new Date(e.dueAt).getTime() < now).length

  const tabs: { id: Tab; label: string; count?: number }[] = [
    ...(isClinician
      ? [
          { id: "review" as const, label: "To review", count: toReview.length },
          { id: "followups" as const, label: "Follow-ups", count: followUps.length },
        ]
      : []),
    ...(isIntake
      ? [
          { id: "unmatched" as const, label: "Unmatched", count: unmatched.length },
          { id: "upload" as const, label: "Upload report" },
        ]
      : []),
    { id: "all", label: "All reports", count: reports.length },
    { id: "expected", label: "Expected results", count: overdueExpected || undefined },
  ]

  const list = tab === "review" ? toReview : tab === "followups" ? followUps : tab === "unmatched" ? unmatched : reports
  const selected = reports.find((r) => r.id === selectedId) ?? null

  useShortcuts({
    r: () => void loaded.reload(),
    j: () => step(1),
    k: () => step(-1),
  })
  function step(delta: number) {
    if (!list.length) return
    const i = list.findIndex((r) => r.id === selectedId)
    const next = list[Math.min(Math.max(i + delta, 0), list.length - 1)]!
    setSelectedId(next.id)
    document.getElementById(`rep-${next.id}`)?.focus()
  }

  const onChanged = async () => {
    setCorrecting(null)
    await loaded.reload()
  }

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Results</h1>
          <p className="muted">
            {isClinician
              ? "Review reports assigned to you, record the action or no action, and track follow-up."
              : "File incoming reports against a verified patient and assign a reviewing clinician."}
          </p>
        </div>
        <Button size="sm" onClick={() => void loaded.reload()} pending={loaded.loading} shortcut="r">
          Refresh
        </Button>
      </header>
      <Tabs tabs={tabs} value={tab} onChange={(t) => setTab(t)} label="Results views" />
      {!loaded.data ? (
        loaded.error ? (
          <ErrorNote error={loaded.error} />
        ) : (
          <Loading label="Loading results" />
        )
      ) : tab === "upload" || correcting ? (
        <div className="page-narrow">
          <UploadReport
            key={correcting?.id ?? "new"}
            replaces={correcting}
            clinicians={clinicians.data}
            onDone={onChanged}
            onCancel={correcting ? () => setCorrecting(null) : undefined}
          />
        </div>
      ) : tab === "expected" ? (
        <ExpectedResults
          expected={expected}
          reports={reports}
          clinicians={clinicians.data}
          names={names}
          patientNames={patientNames}
          now={now}
          onChanged={loaded.reload}
        />
      ) : (
        <div className="split">
          {list.length === 0 ? (
            <Empty title={tab === "review" ? "No reports waiting for your review" : tab === "unmatched" ? "No unmatched reports" : tab === "followups" ? "No open follow-ups" : "No reports yet"} />
          ) : (
            <ul className="worklist" aria-label="Reports">
              {list.map((r) => {
                const s = reportStatus[r.status]
                const overdue = r.status === "awaiting_review" && r.dueAt && new Date(r.dueAt).getTime() < now
                return (
                  <li key={r.id}>
                    <button
                      id={`rep-${r.id}`}
                      type="button"
                      className={`work-row ${r.id === selectedId ? "is-selected" : ""}`}
                      aria-current={r.id === selectedId ? "true" : undefined}
                      onClick={() => setSelectedId(r.id)}
                    >
                      <span className="work-main">
                        <strong>{r.title}</strong>
                        <span className="muted small">
                          {r.patientName ?? "Patient not matched"}, {r.source}, {formatCivilDate(r.reportDate)}
                          {r.revision > 1 ? `, corrected revision ${r.revision}` : ""}
                        </span>
                        {r.dueAt && r.status === "awaiting_review" ? (
                          <span className="work-next">
                            Review due {practiceDateTime(r.dueAt)}
                            {r.assigneeId ? ` by ${names.get(r.assigneeId) ?? "assigned clinician"}` : ""}
                          </span>
                        ) : null}
                      </span>
                      <span className="work-badges">
                        {r.critical ? <Badge tone="alert">Critical</Badge> : null}
                        {overdue ? <Badge tone="alert">Overdue</Badge> : null}
                        <Badge tone={s.tone}>{s.label}</Badge>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {selected ? (
            <ReportDetail
              key={`${selected.id}-${selected.revision}`}
              report={selected}
              actor={actor}
              clinicians={clinicians.data}
              names={names}
              onChanged={onChanged}
              onCorrect={() => setCorrecting(selected)}
            />
          ) : (
            <div className="detail">
              <Empty title="Select a report">Choose a report to see its details and next step.</Empty>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function ReportDetail({
  report: r,
  actor,
  clinicians,
  names,
  onChanged,
  onCorrect,
}: {
  report: Report
  actor: Actor
  clinicians: Clinician[] | null
  names: Map<string, string>
  onChanged: () => Promise<void>
  onCorrect: () => void
}) {
  const isClinician = actor.roles.includes("clinician")
  const isIntake = actor.roles.includes("intake")
  const status = reportStatus[r.status]
  const action = useAction()
  const toast = useToast()
  const [reassigning, setReassigning] = useState(false)

  const completeFollowUp = async () => {
    const done = await action.run("followup", () => api.completeFollowUp(r.id, r.revision))
    if (done) {
      toast("Follow-up marked complete")
      await onChanged()
    }
  }

  return (
    <section className="detail" aria-labelledby="rep-title">
      <header className="detail-head">
        <div>
          <h2 id="rep-title">{r.title}</h2>
          <p className="muted">
            {r.patientName ?? "Not matched to a patient"}
            {r.revision > 1 ? `. Corrected report, revision ${r.revision}. Earlier revisions are preserved.` : ""}
          </p>
        </div>
        <div className="work-badges">
          {r.critical ? <Badge tone="alert">Critical</Badge> : null}
          <Badge tone={status.tone}>{status.label}</Badge>
        </div>
      </header>
      <DefinitionList
        items={[
          ["Source", r.source],
          ["Report date", formatCivilDate(r.reportDate)],
          ["Reviewer", r.assigneeId ? (names.get(r.assigneeId) ?? `Clinician ${shortId(r.assigneeId)}`) : "Not assigned"],
          ["Review due", r.dueAt ? practiceDateTime(r.dueAt) : "Not set"],
          ...(r.studyReference ? ([["Study reference", r.studyReference]] as [string, string][]) : []),
          ...(r.action ? ([["Action recorded", r.action]] as [string, string][]) : []),
          ...(r.followUp
            ? ([
                [
                  "Follow-up",
                  `${r.followUp}${r.followUpDueAt ? `, due ${practiceDateTime(r.followUpDueAt)}` : ""}${r.followUpCompletedAt ? `, completed ${practiceDateTime(r.followUpCompletedAt)}` : ""}`,
                ],
              ] as [string, string][])
            : []),
        ]}
      />
      <div className="row-actions">
        {r.hasFile ? (
          <a className="btn btn-secondary btn-sm" href={api.reportFileUrl(r.id, r.revision)} target="_blank" rel="noopener">
            <span>Open original, revision {r.revision}</span>
          </a>
        ) : null}
        {r.siteUrl ? (
          <a className="btn btn-secondary btn-sm" href={r.siteUrl} target="_blank" rel="noreferrer noopener">
            <span>Open imaging viewer</span>
          </a>
        ) : null}
        {isIntake && r.status !== "unmatched" ? (
          <Button size="sm" onClick={onCorrect}>
            Upload corrected report
          </Button>
        ) : null}
      </div>
      {isIntake && r.status === "unmatched" ? (
        <FileReport report={r} clinicians={clinicians} onDone={onChanged} title="Match to a patient" />
      ) : null}
      {isClinician && r.status === "awaiting_review" && r.assigneeId === actor.userId ? <ReviewForm report={r} onDone={onChanged} /> : null}
      {isClinician && r.status === "awaiting_review" && r.patientId ? (
        reassigning ? (
          <FileReport report={r} clinicians={clinicians} onDone={onChanged} title="Hand over to a covering clinician" keepPatient />
        ) : (
          <Button size="sm" variant="quiet" onClick={() => setReassigning(true)}>
            Hand over review to another clinician
          </Button>
        )
      ) : null}
      {isClinician && r.followUp && !r.followUpCompletedAt ? (
        <div className="action-block">
          <h3>Follow-up</h3>
          <p>{r.followUp}</p>
          <Button variant="primary" onClick={completeFollowUp} pending={action.pending === "followup"}>
            Mark follow-up complete
          </Button>
        </div>
      ) : null}
      <ErrorNote error={action.error} onDismiss={action.clear} />
    </section>
  )
}

function ReviewForm({ report, onDone }: { report: Report; onDone: () => Promise<void> }) {
  const [text, setText] = useState("")
  const [followUp, setFollowUp] = useState("")
  const [followUpDue, setFollowUpDue] = useState(defaultDue(24 * 7))
  const action = useAction()
  const toast = useToast()
  const submit = async (value: string) => {
    const done = await action.run("review", () =>
      api.reviewReport(report.id, {
        revision: report.revision,
        action: value,
        ...(followUp.trim() ? { followUp: followUp.trim(), followUpDueAt: practiceLocalToIso(followUpDue) } : {}),
      }),
    )
    if (done) {
      toast(`Review of revision ${report.revision} recorded`)
      await onDone()
    }
  }
  return (
    <form
      className="action-block"
      onSubmit={(e) => {
        e.preventDefault()
        void submit(text.trim())
      }}
    >
      <h3>Review revision {report.revision}</h3>
      <p className="muted small">Opening the report or a critical flag does not complete the review. Record what you decided.</p>
      <Field label="Action taken">
        {(id) => <textarea id={id} rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="For example, repeat test in 6 weeks" />}
      </Field>
      <div className="grid-2">
        <Field label="Patient follow-up (optional)" hint="Who must tell the patient, or what must happen next.">
          {(id, d) => <input id={id} aria-describedby={d} value={followUp} onChange={(e) => setFollowUp(e.target.value)} />}
        </Field>
        <Field label="Follow-up due">
          {(id) => <input id={id} type="datetime-local" value={followUpDue} onChange={(e) => setFollowUpDue(e.target.value)} disabled={!followUp.trim()} />}
        </Field>
      </div>
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <div className="row-actions">
        <Button onClick={() => void submit("No action required")} pending={action.pending === "review" && !text}>
          Reviewed, no action required
        </Button>
        <Button type="submit" variant="primary" disabled={!text.trim()} pending={action.pending === "review" && Boolean(text)}>
          Record action
        </Button>
      </div>
    </form>
  )
}

function FileReport({
  report,
  clinicians,
  onDone,
  title,
  keepPatient,
}: {
  report: Report
  clinicians: Clinician[] | null
  onDone: () => Promise<void>
  title: string
  keepPatient?: boolean
}) {
  const [patient, setPatient] = useState<Patient | null>(null)
  const [assigneeId, setAssigneeId] = useState("")
  const [due, setDue] = useState(defaultDue(report.critical ? 4 : 48))
  const action = useAction()
  const toast = useToast()
  const patientId = keepPatient ? report.patientId : patient?.id
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!patientId) return
    const done = await action.run("file", () =>
      api.fileReport(report.id, {
        patientId,
        ...(report.encounterId ? { encounterId: report.encounterId } : {}),
        assigneeId,
        dueAt: practiceLocalToIso(due),
        revision: report.revision,
      }),
    )
    if (done) {
      toast(keepPatient ? "Review handed over" : `Filed to ${done.patientName ?? "the patient"} and assigned for review`)
      await onDone()
    }
  }
  return (
    <form className="action-block" onSubmit={submit}>
      <h3>{title}</h3>
      {!keepPatient ? (
        <>
          <p className="muted small">Match on at least name and date of birth from the report itself. Leave it unmatched if unsure.</p>
          <PatientPicker value={patient} onChange={setPatient} allowRegister={false} />
        </>
      ) : null}
      <div className="grid-2">
        <ClinicianSelect clinicians={clinicians} value={assigneeId} onChange={setAssigneeId} label="Reviewing clinician" />
        <Field label="Review due">{(id) => <input id={id} type="datetime-local" required value={due} onChange={(e) => setDue(e.target.value)} />}</Field>
      </div>
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <Button type="submit" variant="primary" pending={action.pending === "file"} disabled={!patientId || !assigneeId}>
        {keepPatient ? "Hand over review" : "File and assign"}
      </Button>
    </form>
  )
}

function UploadReport({
  replaces,
  clinicians,
  onDone,
  onCancel,
}: {
  replaces: Report | null
  clinicians: Clinician[] | null
  onDone: () => Promise<void>
  onCancel?: () => void
}) {
  const fileRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [title, setTitle] = useState(replaces?.title ?? "")
  const [source, setSource] = useState(replaces?.source ?? "")
  const [reportDate, setReportDate] = useState(practiceToday())
  const [patient, setPatient] = useState<Patient | null>(null)
  const [assigneeId, setAssigneeId] = useState(replaces?.assigneeId ?? "")
  const [due, setDue] = useState(defaultDue(48))
  const [critical, setCritical] = useState(false)
  const [studyReference, setStudyReference] = useState(replaces?.studyReference ?? "")
  const [siteUrl, setSiteUrl] = useState(replaces?.siteUrl ?? "")
  const [fileError, setFileError] = useState<string | null>(null)
  const action = useAction()
  const toast = useToast()
  const patientId = replaces ? replaces.patientId : (patient?.id ?? null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!file) return
    const form = new FormData()
    form.set("file", file)
    form.set("title", title.trim())
    form.set("source", source.trim())
    form.set("reportDate", reportDate)
    if (patientId) {
      form.set("patientId", patientId)
      if (assigneeId) form.set("assigneeId", assigneeId)
      form.set("dueAt", practiceLocalToIso(due))
    }
    if (replaces?.encounterId) form.set("encounterId", replaces.encounterId)
    if (critical) form.set("critical", "true")
    if (studyReference.trim()) form.set("studyReference", studyReference.trim())
    if (siteUrl.trim()) form.set("siteUrl", siteUrl.trim())
    if (replaces) {
      form.set("replacesId", replaces.id)
      form.set("revision", String(replaces.revision))
    }
    const done = await action.run("upload", () => api.uploadReport(form))
    if (done) {
      toast(replaces ? `Corrected report saved as revision ${done.revision}. Review reopened.` : done.patientId ? "Report filed and assigned" : "Report held as unmatched")
      setFile(null)
      if (fileRef.current) fileRef.current.value = ""
      await onDone()
    }
  }

  const needsAssignee = Boolean(patientId)
  return (
    <form className="stack card" onSubmit={submit} aria-labelledby="upload-title">
      <h2 id="upload-title" className="panel-title">
        {replaces ? `Upload a corrected version of ${replaces.title}` : "Upload a report"}
      </h2>
      {replaces ? (
        <InfoNote>
          <p>
            The current revision {replaces.revision} stays on file. The corrected report becomes revision {replaces.revision + 1} and reopens
            review.
          </p>
        </InfoNote>
      ) : null}
      <Field label="Report file" hint="PDF, JPEG or PNG." error={fileError}>
        {(id, d) => (
          <input
            id={id}
            ref={fileRef}
            aria-describedby={d}
            type="file"
            required
            accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
            onChange={(e) => {
              const f = e.target.files?.[0] ?? null
              if (f && !ACCEPTED_TYPES.includes(f.type)) {
                setFileError("Choose a PDF, JPEG or PNG file.")
                setFile(null)
                return
              }
              setFileError(null)
              setFile(f)
            }}
          />
        )}
      </Field>
      <div className="grid-2">
        <Field label="Title">{(id) => <input id={id} required value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Full blood count" />}</Field>
        <Field label="Source">{(id) => <input id={id} required value={source} onChange={(e) => setSource(e.target.value)} placeholder="Synthetic Pathology Lab" />}</Field>
      </div>
      <Field label="Report date">{(id) => <input id={id} type="date" required value={reportDate} onChange={(e) => setReportDate(e.target.value)} />}</Field>
      {!replaces ? (
        <>
          <PatientPicker value={patient} onChange={setPatient} allowRegister={false} label="Patient (leave empty to hold as unmatched)" />
          {!patient ? <p className="muted small">Without a patient, the report waits in the unmatched queue.</p> : null}
        </>
      ) : null}
      {needsAssignee ? (
        <div className="grid-2">
          <ClinicianSelect clinicians={clinicians} value={assigneeId} onChange={setAssigneeId} label="Reviewing clinician" />
          <Field label="Review due">{(id) => <input id={id} type="datetime-local" required value={due} onChange={(e) => setDue(e.target.value)} />}</Field>
        </div>
      ) : null}
      <label className="check">
        <input type="checkbox" checked={critical} onChange={(e) => setCritical(e.target.checked)} />
        <span>The source flagged this result as critical</span>
      </label>
      <details className="more">
        <summary>Imaging study reference</summary>
        <div className="grid-2">
          <Field label="Accession or study reference">{(id) => <input id={id} value={studyReference} onChange={(e) => setStudyReference(e.target.value)} />}</Field>
          <Field label="Imaging viewer link" hint="The provider's portal page. Never paste a link that contains a login token.">
            {(id, d) => <input id={id} aria-describedby={d} type="url" value={siteUrl} onChange={(e) => setSiteUrl(e.target.value)} />}
          </Field>
        </div>
      </details>
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <div className="row-actions">
        {onCancel ? <Button onClick={onCancel}>Cancel</Button> : null}
        <Button type="submit" variant="primary" pending={action.pending === "upload"} disabled={!file || (needsAssignee && !assigneeId)}>
          {replaces ? "Upload corrected report" : "Upload report"}
        </Button>
      </div>
    </form>
  )
}

function ExpectedResults({
  expected,
  reports,
  clinicians,
  names,
  patientNames,
  now,
  onChanged,
}: {
  expected: ExpectedResult[]
  reports: Report[]
  clinicians: Clinician[] | null
  names: Map<string, string>
  patientNames: Map<string, string>
  now: number
  onChanged: () => Promise<void>
}) {
  const [patient, setPatient] = useState<Patient | null>(null)
  const [test, setTest] = useState("")
  const [due, setDue] = useState(defaultDue(24 * 3))
  const [assigneeId, setAssigneeId] = useState("")
  const [localNames, setLocalNames] = useState<Map<string, string>>(new Map())
  const action = useAction()
  const toast = useToast()
  const sorted = [...expected].sort((a, b) => Number(Boolean(a.reportId)) - Number(Boolean(b.reportId)) || a.dueAt.localeCompare(b.dueAt))
  const nameOf = (id: string) => patientNames.get(id) ?? localNames.get(id) ?? `Patient record ${shortId(id)}`

  const create = async (e: FormEvent) => {
    e.preventDefault()
    if (!patient) return
    const done = await action.run("expect", () => api.expectResult({ patientId: patient.id, test: test.trim(), dueAt: practiceLocalToIso(due), assigneeId }))
    if (done) {
      setLocalNames((m) => new Map(m).set(patient.id, `${patient.firstName} ${patient.lastName}`))
      toast(`Tracking ${done.test}`)
      setTest("")
      setPatient(null)
      await onChanged()
    }
  }

  const match = async (id: string, reportId: string) => {
    const done = await action.run(`match-${id}`, () => api.matchExpected(id, reportId))
    if (done) {
      toast("Expected result matched")
      await onChanged()
    }
  }

  return (
    <div className="split">
      <div>
        {sorted.length === 0 ? (
          <Empty title="No results being tracked">Track a test you ordered so a missing result is followed up.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <caption className="sr-only">Expected results</caption>
              <thead>
                <tr>
                  <th scope="col">Test</th>
                  <th scope="col">Patient</th>
                  <th scope="col">Due</th>
                  <th scope="col">Clinician</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {sorted.map((x) => {
                  const overdue = !x.reportId && new Date(x.dueAt).getTime() < now
                  const candidates = reports.filter((r) => r.patientId === x.patientId)
                  return (
                    <tr key={x.id}>
                      <td>{x.test}</td>
                      <td>{x.patientName ?? nameOf(x.patientId)}</td>
                      <td className="num">{practiceDateTime(x.dueAt)}</td>
                      <td>{names.get(x.assigneeId) ?? "Assigned clinician"}</td>
                      <td>
                        {x.reportId ? (
                          <Badge tone="done">Received</Badge>
                        ) : (
                          <div className="stack-tight">
                            <Badge tone={overdue ? "alert" : "waiting"}>{overdue ? "Overdue, chase the lab" : "Awaiting result"}</Badge>
                            {candidates.length ? (
                              <select
                                aria-label={`Match ${x.test} to a received report`}
                                defaultValue=""
                                disabled={action.pending === `match-${x.id}`}
                                onChange={(e) => e.target.value && void match(x.id, e.target.value)}
                              >
                                <option value="">Match to a report</option>
                                {candidates.map((r) => (
                                  <option key={r.id} value={r.id}>
                                    {r.title}, {formatCivilDate(r.reportDate)}
                                  </option>
                                ))}
                              </select>
                            ) : null}
                          </div>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <form className="detail stack" onSubmit={create} aria-labelledby="expect-title">
        <h2 id="expect-title" className="panel-title">
          Track an ordered test
        </h2>
        <PatientPicker value={patient} onChange={setPatient} allowRegister={false} />
        <Field label="Test">{(id) => <input id={id} required value={test} onChange={(e) => setTest(e.target.value)} placeholder="HbA1c" />}</Field>
        <div className="grid-2">
          <Field label="Expected by">{(id) => <input id={id} type="datetime-local" required value={due} onChange={(e) => setDue(e.target.value)} />}</Field>
          <ClinicianSelect clinicians={clinicians} value={assigneeId} onChange={setAssigneeId} label="Responsible clinician" />
        </div>
        <ErrorNote error={action.error} onDismiss={action.clear} />
        <Button type="submit" variant="primary" pending={action.pending === "expect"} disabled={!patient || !assigneeId || !test.trim()}>
          Track result
        </Button>
      </form>
    </div>
  )
}
