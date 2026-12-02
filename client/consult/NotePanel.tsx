import { useEffect, useState, type FormEvent } from "react"
import type { Note, Patient } from "../../shared/api"
import { consultationText, type Consultation } from "../../shared/consultation"
import { Badge, Button, ConfirmDialog, ErrorNote, Field, InfoNote, Loading, Section, useToast } from "../components/ui"
import { api, ApiError } from "../lib/api"
import { patientName } from "../lib/format"
import { useAction, useLoad } from "../lib/hooks"
import { formatCivilDate, practiceDateTime } from "../lib/time"
import { ConsultationForm } from "./ConsultationForm"
import { RecordingPanel, type CapturePhase } from "./RecordingPanel"

type NoteContent = { consultation: Consultation } | { text: string }

function noteContent(note: Note | null, kind: Consultation["kind"]): NoteContent {
  if (note) return note.consultation ? { consultation: note.consultation } : { text: note.text }
  return { consultation: {
    kind, reason: "", history: "", examination: "", assessment: "", treatment: "",
    plan: "", followUp: "", reviewBy: "", observations: {}, dentalFindings: [],
  } }
}

const filingLabel = {
  pending: { label: "Filing not confirmed", tone: "waiting" as const },
  failed: { label: "Filing failed", tone: "alert" as const },
  confirmed: { label: "Filed in chart", tone: "done" as const },
}

/**
 * The clinician confirms two identifiers before writing or signing. The draft stays on screen whatever the server
 * says, so a failed save, a stale revision or a dropped connection never loses typed text.
 */
export function EncounterRecord({
  encounterId,
  patient,
  dental,
  onSigned,
  onUnsaved,
  ongoing,
  onCapture,
}: {
  encounterId: string
  patient: Patient
  dental: boolean
  onSigned: () => void
  onUnsaved: (dirty: boolean) => void
  ongoing: boolean
  onCapture: (phase: CapturePhase) => void
}) {
  const loaded = useLoad(() => api.note(encounterId), [encounterId])
  const [rescued, setRescued] = useState<NoteContent | null>(null)
  if (!loaded.data) return loaded.error ? <ErrorNote error={loaded.error} /> : <Loading label="Opening the note" />
  return (
    <>
      {!loaded.data.identityConfirmed ? (
        <IdentityConfirm encounterId={encounterId} patient={patient} onConfirmed={() => void loaded.reload()} />
      ) : (
        <>
          <InfoNote tone="ok">Identity confirmed for this visit.</InfoNote>
          <RecordingPanel encounterId={encounterId} ongoing={ongoing} onPhase={onCapture} />
        </>
      )}
      <NoteEditor
        key={`${encounterId}-${loaded.data.note?.revision ?? "new"}-${loaded.data.note?.status ?? ""}`}
        encounterId={encounterId}
        note={loaded.data.note}
        identityConfirmed={loaded.data.identityConfirmed}
        kind={dental ? "dental" : "medical"}
        reload={loaded.reload}
        onSigned={onSigned}
        rescued={rescued}
        onRescue={setRescued}
        onUnsaved={onUnsaved}
      />
    </>
  )
}

function IdentityConfirm({ encounterId, patient, onConfirmed }: { encounterId: string; patient: Patient; onConfirmed: () => void }) {
  const [firstName, setFirstName] = useState("")
  const [lastName, setLastName] = useState("")
  const [birthDate, setBirthDate] = useState("")
  const action = useAction()
  const toast = useToast()
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const ok = await action.run("identity", () =>
      api.confirmIdentity(encounterId, { firstName: firstName.trim(), lastName: lastName.trim(), birthDate }),
    )
    if (ok) {
      toast("Identity confirmed")
      onConfirmed()
    }
  }
  const mismatch = action.error instanceof ApiError && action.error.code === "identity_mismatch"
  return (
    <form className="identity" onSubmit={submit} aria-labelledby="identity-title">
      <h3 id="identity-title">Confirm who you are seeing</h3>
      <p>
        Ask the patient to state their full name and date of birth, then enter what they say. The chart shows{" "}
        <strong>{patientName(patient)}</strong>, born <strong>{formatCivilDate(patient.birthDate)}</strong>.
      </p>
      <div className="grid-3">
        <Field label="First name as stated">
          {(id) => <input id={id} required value={firstName} onChange={(e) => setFirstName(e.target.value)} />}
        </Field>
        <Field label="Surname as stated">
          {(id) => <input id={id} required value={lastName} onChange={(e) => setLastName(e.target.value)} />}
        </Field>
        <Field label="Date of birth as stated">
          {(id) => <input id={id} type="date" required value={birthDate} onChange={(e) => setBirthDate(e.target.value)} />}
        </Field>
      </div>
      {mismatch ? (
        <div className="note note-error" role="alert">
          <p>
            These details do not match this chart. Do not record anything until the identity is resolved. Check with reception
            whether the right patient was checked in.
          </p>
        </div>
      ) : (
        <ErrorNote error={action.error} onDismiss={action.clear} />
      )}
      <Button type="submit" variant="primary" pending={action.pending === "identity"}>
        Confirm identity
      </Button>
    </form>
  )
}

function NoteEditor({
  encounterId,
  note,
  identityConfirmed,
  kind,
  reload,
  onSigned,
  rescued,
  onRescue,
  onUnsaved,
}: {
  encounterId: string
  note: Note | null
  identityConfirmed: boolean
  kind: Consultation["kind"]
  reload: () => Promise<void>
  onSigned: () => void
  rescued: NoteContent | null
  onRescue: (content: NoteContent | null) => void
  onUnsaved: (dirty: boolean) => void
}) {
  const signed = note?.status === "signed"
  const [draft, setDraft] = useState(() => noteContent(note, kind))
  const [amending, setAmending] = useState(false)
  const [reason, setReason] = useState("")
  const [saved, setSaved] = useState<Note | null>(note)
  const [confirmSign, setConfirmSign] = useState(false)
  const action = useAction()
  const toast = useToast()
  const editable = !signed || amending
  const current = saved ?? note
  const dirty = editable && JSON.stringify(draft) !== JSON.stringify(noteContent(current, kind))
  const displayText = "consultation" in draft ? consultationText(draft.consultation) : draft.text
  const incompleteFinding = "consultation" in draft && draft.consultation.dentalFindings.some(
    (row) => !row.finding.trim() || (!row.tooth && !row.site.trim()),
  )
  const canSave = identityConfirmed && dirty && Boolean(displayText.trim()) && !incompleteFinding && (!amending || Boolean(reason.trim()))

  useEffect(() => {
    onUnsaved(dirty || Boolean(rescued) || action.pending === "save")
    return () => onUnsaved(false)
  }, [dirty, rescued, action.pending, onUnsaved])

  useEffect(() => {
    if (!dirty && !rescued) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [dirty, rescued])

  const save = async () => {
    if (!canSave || action.pending) return
    const isAmendment = amending && signed
    const result = await action.run("save", () =>
      api.saveNote(encounterId, {
        revision: current?.revision ?? null,
        ...draft,
        ...(isAmendment ? { amendmentReason: reason.trim() } : {}),
      }),
    )
    if (result) {
      setSaved(result)
      setDraft(noteContent(result, kind))
      onRescue(null)
      toast(isAmendment ? `Amendment saved as draft revision ${result.revision}` : `Draft saved, revision ${result.revision}`)
      if (isAmendment) await reload()
    }
  }

  const sign = async () => {
    if (!current) return
    const result = await action.run("sign", () => api.signNote(encounterId, current.revision))
    setConfirmSign(false)
    if (result) {
      toast(`Signed revision ${result.revision}`)
      onSigned()
      await reload()
    }
  }

  const stale = action.error instanceof ApiError && ["stale_revision", "consultation_format_changed", "already_signed"].includes(action.error.code)
  const rescue = rescued ? (
    <details className="conflict-copy" open>
      <summary>Unsubmitted changes from this session</summary>
      <pre className="note-text">{"consultation" in rescued ? consultationText(rescued.consultation) : rescued.text}</pre>
      <div className="row-actions">
        {editable && ("consultation" in rescued) === ("consultation" in draft) && (
          <Button size="sm" onClick={() => {
            setDraft(rescued)
            onRescue(null)
          }}>Restore as draft</Button>
        )}
        <Button size="sm" variant="quiet" onClick={() => onRescue(null)}>Discard copy</Button>
      </div>
    </details>
  ) : null

  if (signed && !amending && note) {
    return (
      <Section
        title={`Signed note, revision ${note.revision}`}
        headingLevel={3}
        actions={
          <Button size="sm" onClick={() => setAmending(true)}>
            Amend
          </Button>
        }
      >
        <p className="muted small">
          Signed by {note.signedBy ?? "clinician"} on {note.signedAt ? practiceDateTime(note.signedAt) : "unknown date"}
          {note.amendmentReason ? `. Amendment reason: ${note.amendmentReason}` : ""}
        </p>
        <pre className="note-text">{note.text}</pre>
        {rescue}
        <Filing encounterId={encounterId} note={note} reload={reload} />
        <div className="row-actions">
          <a className="btn btn-secondary btn-sm" href={api.noteExportUrl(encounterId, note.revision, "pdf")} download>
            <span>Download PDF</span>
          </a>
          <a className="btn btn-secondary btn-sm" href={api.noteExportUrl(encounterId, note.revision, "text")} download>
            <span>Download text</span>
          </a>
        </div>
      </Section>
    )
  }

  return (
    <Section
      title={amending ? `Amend signed revision ${note?.revision}` : kind === "dental" ? "Dental consultation" : "Consultation record"}
      headingLevel={3}
      actions={
        <span className="save-state" role="status">
          {action.pending === "save" ? "Saving" : dirty ? "Unsaved changes" : current ? `Draft revision ${current.revision} saved` : null}
        </span>
      }
    >
      {!identityConfirmed ? <InfoNote tone="warn">Confirm the patient's identity above before writing or signing.</InfoNote> : null}
      {amending ? (
        <Field label="Reason for amendment" hint="Recorded with the new revision. The signed original is preserved.">
          {(id, d) => <input id={id} aria-describedby={d} required value={reason} onChange={(e) => setReason(e.target.value)} />}
        </Field>
      ) : null}
      <div onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
          event.preventDefault()
          void save()
        }
      }}>
        {"consultation" in draft ? (
          <ConsultationForm value={draft.consultation} onChange={(consultation) => setDraft({ consultation })} disabled={!identityConfirmed || action.pending === "save"} />
        ) : (
          <Field label={kind === "dental" ? "Dental note" : "Consultation note"}>
            {(id) => <textarea id={id} className="note-editor" value={draft.text} readOnly={!identityConfirmed || action.pending === "save"} onChange={(event) => setDraft({ text: event.target.value })} />}
          </Field>
        )}
      </div>
      {incompleteFinding && <p className="small muted">Complete or remove each open tooth or oral site finding before saving.</p>}
      {stale ? (
        <div className="note note-error" role="alert">
          <p>A newer revision was saved elsewhere. Load the latest version to compare it with your changes.</p>
          <div className="row-actions">
            <Button
              size="sm"
              onClick={async () => {
                if (dirty) onRescue(draft)
                action.clear()
                await reload()
              }}
            >
              Load latest version
            </Button>
          </div>
        </div>
      ) : (
        <ErrorNote error={action.error} onDismiss={action.clear} />
      )}
      {rescue}
      <div className="row-actions">
        {amending ? (
          <Button
            onClick={() => {
              setAmending(false)
              setDraft(noteContent(note, kind))
              action.clear()
            }}
          >
            Discard amendment
          </Button>
        ) : null}
        <Button onClick={() => void save()} pending={action.pending === "save"} disabled={!canSave} shortcut="Ctrl+S">
          Save draft
        </Button>
        {!amending ? (
          <Button
            variant="primary"
            onClick={() => setConfirmSign(true)}
            disabled={!current || dirty || !identityConfirmed || current.status !== "draft"}
            title={!identityConfirmed ? "Confirm identity first" : dirty ? "Save the draft first" : undefined}
          >
            Sign revision {current?.revision ?? ""}
          </Button>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirmSign}
        title={`Sign revision ${current?.revision}?`}
        confirmLabel="Sign note"
        pending={action.pending === "sign"}
        onConfirm={() => void sign()}
        onCancel={() => setConfirmSign(false)}
      >
        <p>You are signing the clinical record saved as revision {current?.revision}. Any later change needs an amendment with a reason.</p>
      </ConfirmDialog>
    </Section>
  )
}

function Filing({ encounterId, note, reload }: { encounterId: string; note: Note; reload: () => Promise<void> }) {
  const [reason, setReason] = useState("")
  const [reporting, setReporting] = useState(false)
  const action = useAction()
  const toast = useToast()
  const status = note.filingStatus ?? "pending"
  const record = async (s: "confirmed" | "failed") => {
    const done = await action.run(s, () =>
      api.fileNote(encounterId, { revision: note.revision, status: s, ...(s === "failed" ? { reason: reason.trim() } : {}) }),
    )
    if (done) {
      toast(s === "confirmed" ? "Filing confirmed" : "Failed filing recorded")
      setReporting(false)
      await reload()
    }
  }
  return (
    <div className={`filing filing-${status}`}>
      <div className="filing-head">
        <Badge tone={filingLabel[status].tone}>{filingLabel[status].label}</Badge>
        {status === "failed" ? <span>This revision is not in the chart yet. Confirm once it has been filed.</span> : null}
        {status === "pending" ? <span>Check the signed revision reached the patient's chart.</span> : null}
      </div>
      {status !== "confirmed" ? (
        reporting ? (
          <div className="stack">
            <Field label="What went wrong">
              {(id) => <input id={id} required value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />}
            </Field>
            <div className="row-actions">
              <Button size="sm" onClick={() => setReporting(false)}>
                Back
              </Button>
              <Button size="sm" variant="danger" disabled={!reason.trim()} pending={action.pending === "failed"} onClick={() => void record("failed")}>
                Record failed filing
              </Button>
            </div>
          </div>
        ) : (
          <div className="row-actions">
            <Button size="sm" variant="primary" pending={action.pending === "confirmed"} onClick={() => void record("confirmed")}>
              Confirm filed in chart
            </Button>
            {status === "pending" ? (
              <Button size="sm" onClick={() => setReporting(true)}>
                Filing failed
              </Button>
            ) : null}
          </div>
        )
      ) : null}
      <ErrorNote error={action.error} onDismiss={action.clear} />
    </div>
  )
}
