import { useEffect, useState, type FormEvent } from "react"
import type { Note, Patient } from "../../shared/api"
import { Badge, Button, ConfirmDialog, ErrorNote, Field, InfoNote, Loading, Section, useToast } from "../components/ui"
import { api, ApiError } from "../lib/api"
import { patientName } from "../lib/format"
import { useAction, useLoad } from "../lib/hooks"
import { formatCivilDate, practiceDateTime } from "../lib/time"

const TEMPLATE = "Reason for visit:\n\nSubjective:\n\nObjective:\n\nAssessment:\n\nPlan:\n"
const DENTAL_TEMPLATE = "Reason for visit:\n\nDental and relevant medical history:\n\nExamination and findings (tooth or site, surface):\n\nAssessment:\n\nTreatment performed and consent recorded:\n\nTreatment plan and follow-up:\n"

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
}: {
  encounterId: string
  patient: Patient
  dental: boolean
  onSigned: () => void
}) {
  const loaded = useLoad(() => api.note(encounterId), [encounterId])
  // Text rescued from a stale save survives reloading the latest revision.
  const [rescued, setRescued] = useState<string | null>(null)
  if (!loaded.data) return loaded.error ? <ErrorNote error={loaded.error} /> : <Loading label="Opening the note" />
  return (
    <>
      {!loaded.data.identityConfirmed ? (
        <IdentityConfirm encounterId={encounterId} patient={patient} onConfirmed={() => void loaded.reload()} />
      ) : (
        <InfoNote tone="ok">
          <p>Identity confirmed against the chart for this visit.</p>
        </InfoNote>
      )}
      <NoteEditor
        key={`${encounterId}-${loaded.data.note?.revision ?? "new"}-${loaded.data.note?.status ?? ""}`}
        encounterId={encounterId}
        note={loaded.data.note}
        identityConfirmed={loaded.data.identityConfirmed}
        template={dental ? DENTAL_TEMPLATE : TEMPLATE}
        label={dental ? "Dental note" : "Consultation note"}
        reload={loaded.reload}
        onSigned={onSigned}
        rescued={rescued}
        onRescue={setRescued}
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
  template,
  label,
  reload,
  onSigned,
  rescued,
  onRescue,
}: {
  encounterId: string
  note: Note | null
  identityConfirmed: boolean
  template: string
  label: string
  reload: () => Promise<void>
  onSigned: () => void
  rescued: string | null
  onRescue: (text: string | null) => void
}) {
  const signed = note?.status === "signed"
  const [text, setText] = useState(note ? note.text : template)
  const [amending, setAmending] = useState(false)
  const [reason, setReason] = useState("")
  const [saved, setSaved] = useState<Note | null>(note)
  const [confirmSign, setConfirmSign] = useState(false)
  const action = useAction()
  const toast = useToast()
  const editable = !signed || amending
  const baseline = amending && note ? note.text : saved ? saved.text : template
  const dirty = editable && text !== baseline && text.trim() !== ""
  const current = saved ?? note

  useEffect(() => {
    if (!dirty) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [dirty])

  const save = async () => {
    const isAmendment = amending && signed
    const result = await action.run("save", () =>
      api.saveNote(encounterId, {
        revision: current?.revision ?? null,
        text,
        ...(isAmendment ? { amendmentReason: reason.trim() } : {}),
      }),
    )
    if (result) {
      setSaved(result)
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

  const stale = action.error instanceof ApiError && action.error.status === 409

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
      title={amending ? `Amend signed revision ${note?.revision}` : current ? `Draft note, revision ${current.revision}` : "New note"}
      headingLevel={3}
      actions={
        <span className="save-state" role="status">
          {action.pending === "save" ? "Saving" : dirty ? "Unsaved changes" : current ? "Saved" : "Not saved yet"}
        </span>
      }
    >
      {!identityConfirmed ? <InfoNote tone="warn">Confirm the patient's identity above before writing or signing.</InfoNote> : null}
      {amending ? (
        <Field label="Reason for amendment" hint="Recorded with the new revision. The signed original is preserved.">
          {(id, d) => <input id={id} aria-describedby={d} required value={reason} onChange={(e) => setReason(e.target.value)} />}
        </Field>
      ) : null}
      <label className="sr-only" htmlFor={`note-${encounterId}`}>
        {label}
      </label>
      <textarea
        id={`note-${encounterId}`}
        className="note-editor"
        value={text}
        readOnly={!identityConfirmed}
        aria-readonly={!identityConfirmed}
        spellCheck
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
            e.preventDefault()
            if (identityConfirmed && dirty && (!amending || reason.trim())) void save()
          }
        }}
      />
      {stale ? (
        <div className="note note-error" role="alert">
          <p>A newer revision of this note was saved elsewhere. Your text is still in the editor. Load the latest version to continue.</p>
          <div className="row-actions">
            <Button
              size="sm"
              onClick={async () => {
                // Keep a copy of the typed text so the clinician can merge it into the latest revision.
                onRescue(text)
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
      {rescued && rescued !== text ? (
        <details className="conflict-copy" open>
          <summary>Your text from the save that was not accepted</summary>
          <pre className="note-text">{rescued}</pre>
          <div className="row-actions">
            <Button size="sm" onClick={() => setText(rescued)}>
              Replace editor text with this copy
            </Button>
            <Button size="sm" variant="quiet" onClick={() => onRescue(null)}>
              Discard copy
            </Button>
          </div>
        </details>
      ) : null}
      <div className="row-actions">
        {amending ? (
          <Button
            onClick={() => {
              setAmending(false)
              setText(note?.text ?? "")
              action.clear()
            }}
          >
            Discard amendment
          </Button>
        ) : null}
        <Button onClick={() => void save()} pending={action.pending === "save"} disabled={!identityConfirmed || !dirty || (amending && !reason.trim())} shortcut="Ctrl+S">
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
        <p>You are signing the exact text saved as revision {current?.revision}. Any later change needs an amendment with a reason.</p>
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
