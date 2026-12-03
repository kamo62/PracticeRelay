import { useState, type FormEvent } from "react"
import type { Chart, Note, Report } from "../../shared/api"
import { Badge, Button, Empty, ErrorNote, Field, Loading, Section, useToast } from "../components/ui"
import { api } from "../lib/api"
import { reportStatus } from "../lib/format"
import { useAction, useLoad } from "../lib/hooks"
import { formatCivilDate, practiceDateOf, practiceDateTime } from "../lib/time"
import { PriorConsultation } from "./ConsultationForm"

/** The longitudinal file. Loaded only when a clinician opens a visit, never with the diary. */
export function ChartPanel({ patientId, encounterId, appointmentPreview, refreshKey }: {
  patientId: string; encounterId: string | null; appointmentPreview?: string; refreshKey?: number
}) {
  const loaded = useLoad(() => appointmentPreview ? api.appointmentChart(appointmentPreview) : api.chart(patientId), [patientId, appointmentPreview, refreshKey])
  const [editing, setEditing] = useState(false)
  if (!loaded.data) return loaded.error ? <ErrorNote error={loaded.error} /> : <Loading label="Opening the patient file" />
  const chart = loaded.data
  const signed = chart.notes.filter((note) => note.status === "signed")
  const prior = signed.find((note) => note.encounterId !== encounterId)
  return (
    <div className="chart">
      <header className="chart-head">
        <h2>Patient file</h2>
        {!appointmentPreview && (
          <a className="btn btn-quiet btn-sm" href={api.chartExportUrl(patientId)} download><span>Export file</span></a>
        )}
      </header>
      <Section
        title="Clinical summary"
        headingLevel={3}
        actions={
          !appointmentPreview && !editing ? (
            <Button size="sm" onClick={() => setEditing(true)}>
              Review and verify
            </Button>
          ) : null
        }
      >
        {editing && !appointmentPreview ? (
          <SummaryEditor
            chart={chart}
            onCancel={() => setEditing(false)}
            onSaved={async () => {
              setEditing(false)
              await loaded.reload()
            }}
          />
        ) : (
          <Summary chart={chart} />
        )}
      </Section>
      {prior && (
        <Section title="Most recent signed prior visit" headingLevel={3}>
          <p className="small muted">{prior.visitDate ? `Visit on ${formatCivilDate(prior.visitDate)}` : `Signed ${prior.signedAt ? practiceDateTime(prior.signedAt) : "on an unknown date"}`}</p>
          {prior.consultation && <PriorConsultation value={prior.consultation} />}
          <details><summary>Read signed record</summary><pre className="note-text">{prior.text}</pre></details>
        </Section>
      )}
      <Section title={`Signed notes (${signed.length})`} headingLevel={3}>
        {signed.length === 0 ? <Empty title="No signed notes yet" /> : <NoteHistory notes={signed} encounterId={encounterId} />}
      </Section>
      <Section title={`Reports (${chart.reports.length})`} headingLevel={3}>
        {chart.reports.length === 0 ? <Empty title="No reports on file" /> : <ReportList reports={chart.reports} preview={Boolean(appointmentPreview)} />}
      </Section>
    </div>
  )
}

function Summary({ chart }: { chart: Chart }) {
  const allergies =
    chart.allergies.status === "unknown"
      ? "Not yet asked"
      : chart.allergies.status === "none"
        ? "No known allergies (recorded)"
        : chart.allergies.items.join(", ")
  return (
    <div className="summary">
      <div className={`allergy allergy-${chart.allergies.status}`}>
        <span className="allergy-label">Allergies</span>
        <strong>{allergies}</strong>
      </div>
      <div>
        <h4>Conditions</h4>
        {chart.conditions.length ? (
          <ul className="plain-list">
            {chart.conditions.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        ) : (
          <p className="muted">None recorded</p>
        )}
      </div>
      <div>
        <h4>Current medicines</h4>
        {chart.medicines.length ? (
          <ul className="plain-list">
            {chart.medicines.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        ) : (
          <p className="muted">None recorded</p>
        )}
      </div>
      <p className="muted small">
        Source: {chart.summarySource ?? "not recorded"}.{" "}
        {chart.summaryVerifiedAt ? `Last verified ${practiceDateTime(chart.summaryVerifiedAt)}.` : "Not yet verified by a clinician."}
      </p>
    </div>
  )
}

const lines = (s: string) =>
  s
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)

function SummaryEditor({ chart, onSaved, onCancel }: { chart: Chart; onSaved: () => Promise<void>; onCancel: () => void }) {
  const [conditions, setConditions] = useState(chart.conditions.join("\n"))
  const [medicines, setMedicines] = useState(chart.medicines.join("\n"))
  const [allergyStatus, setAllergyStatus] = useState(chart.allergies.status)
  const [allergyItems, setAllergyItems] = useState(chart.allergies.items.join("\n"))
  const [source, setSource] = useState(chart.summarySource ?? "Patient interview")
  const action = useAction()
  const toast = useToast()
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const done = await action.run("summary", () =>
      api.updateSummary(chart.patient.id, {
        conditions: lines(conditions),
        medicines: lines(medicines),
        allergies: { status: allergyStatus, items: allergyStatus === "recorded" ? lines(allergyItems) : [] },
        summarySource: source.trim(),
      }),
    )
    if (done) {
      toast("Clinical summary verified")
      await onSaved()
    }
  }
  return (
    <form className="stack" onSubmit={submit}>
      <fieldset className="radios">
        <legend>Allergies</legend>
        {(["unknown", "none", "recorded"] as const).map((s) => (
          <label key={s} className="check check-inline">
            <input type="radio" name="allergy-status" checked={allergyStatus === s} onChange={() => setAllergyStatus(s)} />
            <span>{s === "unknown" ? "Not yet asked" : s === "none" ? "No known allergies" : "Allergies recorded"}</span>
          </label>
        ))}
      </fieldset>
      {allergyStatus === "recorded" ? (
        <Field label="Allergies, one per line">{(id) => <textarea id={id} rows={3} value={allergyItems} onChange={(e) => setAllergyItems(e.target.value)} />}</Field>
      ) : null}
      <Field label="Conditions, one per line">{(id) => <textarea id={id} rows={3} value={conditions} onChange={(e) => setConditions(e.target.value)} />}</Field>
      <Field label="Current medicines, one per line">{(id) => <textarea id={id} rows={3} value={medicines} onChange={(e) => setMedicines(e.target.value)} />}</Field>
      <Field label="Source of this summary" hint="For example, patient interview or the referral letter it came from.">
        {(id, d) => <input id={id} aria-describedby={d} required value={source} onChange={(e) => setSource(e.target.value)} />}
      </Field>
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <div className="row-actions">
        <Button onClick={onCancel}>Cancel</Button>
        <Button type="submit" variant="primary" pending={action.pending === "summary"}>
          Save and mark verified
        </Button>
      </div>
    </form>
  )
}

function NoteHistory({ notes, encounterId }: { notes: Note[]; encounterId: string | null }) {
  return (
    <ol className="timeline">
      {notes.map((n) => (
        <li key={`${n.id}-${n.revision}`}>
          <details>
            <summary>
              <span className="timeline-date">{n.visitDate ? formatCivilDate(n.visitDate) : n.signedAt ? formatCivilDate(practiceDateOf(n.signedAt)) : "Undated"}</span>
              <span>
                Revision {n.revision}
                {n.amendmentReason ? `, amended: ${n.amendmentReason}` : ""}
              </span>
              {n.encounterId === encounterId ? <span className="tag">This visit</span> : null}
              {n.filingStatus === "failed" ? <Badge tone="alert">Filing failed</Badge> : null}
            </summary>
            <p className="muted small">
              Signed by {n.signedBy ?? "clinician"}
              {n.signedAt ? ` at ${practiceDateTime(n.signedAt)}` : ""}
            </p>
            <pre className="note-text">{n.text}</pre>
          </details>
        </li>
      ))}
    </ol>
  )
}

export function ReportList({ reports, preview = false }: { reports: Report[]; preview?: boolean }) {
  return (
    <ul className="report-list">
      {reports.map((r) => {
        const status = reportStatus[r.status]
        return (
          <li key={`${r.id}-${r.revision}`}>
            <div className="report-line">
              <strong>{r.title}</strong>
              {r.critical ? <Badge tone="alert">Critical</Badge> : null}
              <Badge tone={status.tone}>{status.label}</Badge>
            </div>
            <p className="muted small">
              {r.source}, reported {formatCivilDate(r.reportDate)}
              {r.revision > 1 ? `, corrected (revision ${r.revision})` : ""}
            </p>
            {r.action ? <p className="small">Action: {r.action}</p> : null}
            {r.studyReference ? (
              <p className="small">
                Study {r.studyReference}
                {r.siteUrl && !preview ? (
                  <>
                    {", "}
                    <a href={r.siteUrl} target="_blank" rel="noreferrer noopener">
                      open in the imaging provider's viewer
                    </a>
                  </>
                ) : null}
              </p>
            ) : null}
            {r.hasFile && !preview ? (
              <a className="small" href={api.reportFileUrl(r.id, r.revision)} target="_blank" rel="noopener">
                Open original (revision {r.revision})
              </a>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}
