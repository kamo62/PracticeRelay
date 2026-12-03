import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { Actor, Appointment, Day } from "../../shared/api"
import { DayHeader } from "../components/DayHeader"
import { Badge, Button, ConfirmDialog, Empty, ErrorNote, InfoNote, Loading, useToast } from "../components/ui"
import { api } from "../lib/api"
import { appointmentStatus, patientFileName, patientName } from "../lib/format"
import { useAction, useDay, useLoad, useNow, useShortcuts } from "../lib/hooks"
import { ageOn, elapsedMinutes, formatCivilDate, formatDuration, practiceTime, practiceToday } from "../lib/time"
import { waitText } from "../frontdesk/queue"
import { ChargePanel } from "./ChargePanel"
import { ChartPanel } from "./ChartPanel"
import { EncounterRecord } from "./NotePanel"
import { captureLabels, type CapturePhase } from "./RecordingPanel"

function currentAndNext(mine: Appointment[]) {
  const current = mine.find((a) => a.status === "in_consultation") ?? null
  const waiting = mine
    .filter((a) => a.status === "arrived")
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || (a.arrivedAt ?? "").localeCompare(b.arrivedAt ?? ""))
  return { current, next: waiting[0] ?? null, waiting }
}

export function ConsultingRoom({ actor, capture, onCapture }: {
  actor: Actor; capture: CapturePhase; onCapture: (phase: CapturePhase) => void
}) {
  const dental = actor.profession === "dentist"
  const [date, setDate] = useState(practiceToday)
  const feed = useDay(date)
  const now = useNow(15000)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [leave, setLeave] = useState<{ date: string } | { id: string; focus?: boolean } | null>(null)
  const toast = useToast()
  const unsaved = useRef(false)
  const onUnsaved = useCallback((dirty: boolean) => { unsaved.current = dirty }, [])
  const day = feed.day
  const mine = useMemo(
    () => (day ? day.appointments.filter((a) => a.clinicianId === actor.userId).sort((a, b) => a.startsAt.localeCompare(b.startsAt)) : []),
    [day, actor.userId],
  )
  const { current, next, waiting } = currentAndNext(mine)
  const today = date === practiceToday(new Date(now))
  const delay = today ? Math.max(
    current ? elapsedMinutes(current.endsAt, now) : 0,
    ...waiting.map((appointment) => elapsedMinutes(appointment.startsAt, now)),
  ) : 0

  // Default to the patient in the room, else the next one waiting, but never override a choice the clinician made.
  useEffect(() => {
    if (selectedId && mine.some((a) => a.id === selectedId)) return
    const fallback = current ?? next ?? null
    if (fallback) setSelectedId(fallback.id)
  }, [mine, current, next, selectedId])

  const visible = mine.filter((a) => a.status !== "cancelled")
  useShortcuts({
    j: () => step(1),
    k: () => step(-1),
  })
  function step(delta: number) {
    if (!visible.length) return
    const i = visible.findIndex((a) => a.id === selectedId)
    const target = visible[Math.min(Math.max(i + delta, 0), visible.length - 1)]!
    move({ id: target.id, focus: true })
  }

  function changeView(next: NonNullable<typeof leave>) {
    if ("date" in next) {
      setDate(next.date)
      setSelectedId(null)
    } else {
      setSelectedId(next.id)
      if (next.focus) document.getElementById(`mine-${next.id}`)?.focus()
    }
  }

  function move(next: NonNullable<typeof leave>) {
    if (("date" in next ? next.date === date : next.id === selectedId)) return
    if (capture !== "idle") {
      toast("Stop recording and save or discard the audio before moving to another visit.", "error")
      return
    }
    if (unsaved.current) setLeave(next)
    else changeView(next)
  }

  const selected = mine.find((a) => a.id === selectedId) ?? null

  return (
    <div className="consult">
      <DayHeader title={dental ? "Dental room" : "Consulting room"} date={date} onDate={(day) => move({ date: day })} feed={feed} />
      {!day ? (
        feed.error ? (
          <ErrorNote error={feed.error} />
        ) : (
          <Loading label="Loading your day" />
        )
      ) : (
        <div className="consult-body">
          <nav className="myday" aria-label="My patients today">
            <div className="now-next">
              <NowNextCard label="With you now" appointment={current} now={now} onOpen={(id) => move({ id })} />
              <NowNextCard label="Next waiting" appointment={next} now={now} onOpen={(id) => move({ id })} extra={waiting.length > 1 ? `${waiting.length - 1} more waiting` : undefined} />
            </div>
            <div className="agenda-head">
              <h2 className="myday-title">Agenda</h2>
              {today && (delay > 0
                ? <Badge tone="alert">{formatDuration(delay)} behind</Badge>
                : <Badge tone="done">No active delay</Badge>)}
            </div>
            {visible.length === 0 ? (
              <Empty title="No patients booked with you" />
            ) : (
              <ul className="myday-list">
                {visible.map((a, index) => {
                  const status = appointmentStatus[a.status]
                  const overrun = today && a.status === "in_consultation" ? elapsedMinutes(a.endsAt, now) : 0
                  const lateStart = today && a.status === "arrived" ? elapsedMinutes(a.startsAt, now) : 0
                  const showNow = today && Date.parse(a.startsAt) > now && (index === 0 || Date.parse(visible[index - 1].startsAt) <= now)
                  return (
                    <li key={a.id}>
                      {showNow && <div className="agenda-now">Now {practiceTime(new Date(now))}</div>}
                      <button
                        id={`mine-${a.id}`}
                        type="button"
                        className={`myday-row ${a.id === selectedId ? "is-selected" : ""}`}
                        aria-current={a.id === selectedId ? "true" : undefined}
                        onClick={() => move({ id: a.id })}
                      >
                        <span className="num">{practiceTime(a.startsAt)}<small>{practiceTime(a.endsAt)}</small></span>
                        <span className="myday-name">{patientFileName(a.patient)}</span>
                        <Badge tone={status.tone}>
                          {status.label}
                          {today && a.status === "arrived" && a.arrivedAt ? `, ${waitText(a, now)}` : ""}
                        </Badge>
                        {overrun > 0 && <span className="agenda-delay">{formatDuration(overrun)} past end</span>}
                        {lateStart > 0 && <span className="agenda-delay">{formatDuration(lateStart)} past start</span>}
                        {today && Date.parse(a.startsAt) < now && a.status === "booked" && <span className="agenda-delay">Not checked in</span>}
                      </button>
                    </li>
                  )
                })}
                {today && Date.parse(visible[visible.length - 1].startsAt) <= now && <li className="agenda-now">Now {practiceTime(new Date(now))}</li>}
              </ul>
            )}
            <WorkCounts actor={actor} />
          </nav>
          {selected ? (
            <Encounter key={selected.id} appointment={selected} day={day} dental={dental} onChanged={feed.refresh}
              capture={capture} onCapture={onCapture} onUnsaved={onUnsaved} hasCurrent={Boolean(current && current.id !== selected.id)} />
          ) : (
            <div className="encounter">
              <Empty title="Choose a patient">Select a patient from your day to open the visit.</Empty>
            </div>
          )}
        </div>
      )}
      <ConfirmDialog open={Boolean(leave)} title="Leave this visit?" confirmLabel="Discard and leave"
        danger onCancel={() => setLeave(null)} onConfirm={() => {
          if (leave) changeView(leave)
          setLeave(null)
        }}>
        <p>This visit has unsaved changes. Keep this visit open to save your draft.</p>
      </ConfirmDialog>
    </div>
  )
}

function NowNextCard({
  label,
  appointment,
  now,
  onOpen,
  extra,
}: {
  label: string
  appointment: Appointment | null
  now: number
  onOpen: (id: string) => void
  extra?: string
}) {
  return (
    <div className="nn-card">
      <span className="nn-label">{label}</span>
      {appointment ? (
        <button type="button" className="nn-body" onClick={() => onOpen(appointment.id)}>
          <strong>{patientName(appointment.patient)}</strong>
          <span>
            {practiceTime(appointment.startsAt)}
            {appointment.arrivedAt && appointment.status === "arrived" ? `, waiting ${waitText(appointment, now)}` : ""}
            {appointment.walkIn ? ", walk-in" : ""}
          </span>
        </button>
      ) : (
        <span className="nn-empty">Nobody</span>
      )}
      {extra ? <span className="nn-extra">{extra}</span> : null}
    </div>
  )
}

function WorkCounts({ actor }: { actor: Actor }) {
  const reports = useLoad(() => api.reports(), [])
  const scheme = useLoad(() => api.scheme(), [])
  const toReview = reports.data?.reports.filter((r) => r.status === "awaiting_review" && r.assigneeId === actor.userId) ?? []
  const critical = toReview.filter((r) => r.critical).length
  const followUps = reports.data?.reports.filter((r) => r.followUp && !r.followUpCompletedAt && r.assigneeId === actor.userId).length ?? 0
  const approvals = scheme.data?.requests.filter((s) => s.clinicianId === actor.userId && (s.state === "verified" || s.state === "awaiting_approval")).length ?? 0
  return (
    <div className="workcounts">
      <h2 className="myday-title">Also waiting for you</h2>
      <ul className="plain-list">
        <li>
          <a href="#/results">
            {toReview.length} result{toReview.length === 1 ? "" : "s"} to review
            {critical ? `, ${critical} critical` : ""}
          </a>
        </li>
        <li>
          <a href="#/results">{followUps} open follow-up{followUps === 1 ? "" : "s"}</a>
        </li>
        <li>
          <a href="#/scheme">
            {approvals} scheme response{approvals === 1 ? "" : "s"} to approve
          </a>
        </li>
      </ul>
    </div>
  )
}

function Encounter({ appointment, day, dental, onChanged, capture, onCapture, onUnsaved, hasCurrent }: {
  appointment: Appointment
  day: Day
  dental: boolean
  onChanged: () => void
  capture: CapturePhase
  onCapture: (phase: CapturePhase) => void
  onUnsaved: (dirty: boolean) => void
  hasCurrent: boolean
}) {
  const action = useAction()
  const toast = useToast()
  const [confirmEnd, setConfirmEnd] = useState(false)
  const [chartKey, setChartKey] = useState(0)
  const status = appointmentStatus[appointment.status]
  const p = appointment.patient
  const today = practiceToday()
  const encounterId = appointment.encounterId
  const checkout = appointment.status === "ready_for_checkout" || appointment.status === "closed"

  const start = async () => {
    const done = await action.run("start", () => api.startVisit(appointment.id))
    if (done) {
      toast(`Consultation started with ${patientName(done.patient)}`)
      onChanged()
    }
  }
  const end = async () => {
    const done = await action.run("end", () => api.endVisit(appointment.id))
    setConfirmEnd(false)
    if (done) {
      toast(`Consultation ended. ${patientName(done.patient)} is ready for checkout`)
      onChanged()
    }
  }

  return (
    <>
      <section className="encounter" aria-labelledby="enc-title">
        <header className="pinned" aria-label="Current patient">
          <div className="pinned-id">
            <h2 id="enc-title">{patientName(p)}</h2>
            <p>
              Born {formatCivilDate(p.birthDate)}, age {ageOn(p.birthDate, today)}
              <span className="pinned-sep" aria-hidden="true" />
              Booked {practiceTime(appointment.startsAt)} to {practiceTime(appointment.endsAt)}
              {appointment.walkIn ? ", walk-in" : ""}
            </p>
          </div>
          <div className="pinned-state">
            <Badge tone={status.tone}>{status.label}</Badge>
            {capture !== "idle" && <Badge tone={capture === "recording" ? "alert" : "waiting"}>{captureLabels[capture]}</Badge>}
          </div>
          <div className="pinned-actions">
            {appointment.status === "arrived" ? (
                <Button variant="primary" onClick={start} pending={action.pending === "start"} disabled={day.date !== today || hasCurrent}>
                Start consultation
              </Button>
            ) : null}
            {appointment.status === "in_consultation" ? (
              <Button variant="primary" onClick={() => setConfirmEnd(true)} disabled={capture !== "idle"}>
                End consultation
              </Button>
            ) : null}
          </div>
        </header>
        <ErrorNote error={action.error} onDismiss={action.clear} />
        {appointment.status === "booked" ? (
          <InfoNote>
            <p>Not checked in yet. Reception confirms identity and checks the patient in before you can start.</p>
          </InfoNote>
        ) : null}
        {appointment.status === "arrived" && hasCurrent ? (
          <InfoNote tone="warn">
            <p>End your current consultation before starting this visit.</p>
          </InfoNote>
        ) : null}
        {appointment.status === "no_show" || appointment.status === "cancelled" ? (
          <InfoNote>
            <p>This appointment did not go ahead.</p>
          </InfoNote>
        ) : null}
        {encounterId ? (
          <div className="encounter-work">
            <EncounterRecord encounterId={encounterId} patient={p} dental={dental} ongoing={appointment.status === "in_consultation"}
              onCapture={onCapture} onSigned={() => setChartKey((k) => k + 1)} onUnsaved={onUnsaved} />
            <details className="consultation-charges" open={checkout || undefined}>
              <summary>Charges and checkout</summary>
              <ChargePanel encounterId={encounterId} checkout={checkout} />
            </details>
          </div>
        ) : null}
      </section>
      <aside className="chart-pane" aria-label="Patient file">
        {encounterId ? (
          <ChartPanel patientId={p.id} encounterId={encounterId} refreshKey={chartKey} />
        ) : appointment.status === "booked" || appointment.status === "arrived" ? (
          <ChartPanel patientId={p.id} encounterId={null} appointmentPreview={appointment.id} />
        ) : (
          <Empty title="No clinical record for this appointment" />
        )}
      </aside>
      <ConfirmDialog
        open={confirmEnd}
        title="End this consultation?"
        confirmLabel="End consultation"
        pending={action.pending === "end"}
        onConfirm={() => void end()}
        onCancel={() => setConfirmEnd(false)}
      >
        <p>
          {patientName(p)} moves to checkout. You can still sign the note and correct charges afterwards.
        </p>
      </ConfirmDialog>
    </>
  )
}
