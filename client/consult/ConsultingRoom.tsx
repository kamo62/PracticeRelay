import { useEffect, useMemo, useState } from "react"
import type { Actor, Appointment, Day } from "../../shared/api"
import { DayHeader } from "../components/DayHeader"
import { Badge, Button, ConfirmDialog, Empty, ErrorNote, InfoNote, Loading, useToast } from "../components/ui"
import { api } from "../lib/api"
import { appointmentStatus, patientFileName, patientName } from "../lib/format"
import { useAction, useDay, useLoad, useNow, useShortcuts } from "../lib/hooks"
import { ageOn, formatCivilDate, practiceTime, practiceToday } from "../lib/time"
import { waitText } from "../frontdesk/queue"
import { ChargePanel } from "./ChargePanel"
import { ChartPanel } from "./ChartPanel"
import { EncounterRecord } from "./NotePanel"

function currentAndNext(mine: Appointment[]) {
  const current = mine.find((a) => a.status === "in_consultation") ?? null
  const waiting = mine
    .filter((a) => a.status === "arrived")
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || (a.arrivedAt ?? "").localeCompare(b.arrivedAt ?? ""))
  return { current, next: waiting[0] ?? null, waiting }
}

export function ConsultingRoom({ actor }: { actor: Actor }) {
  const dental = actor.profession === "dentist"
  const [date, setDate] = useState(practiceToday)
  const feed = useDay(date)
  const now = useNow(15000)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const day = feed.day
  const mine = useMemo(
    () => (day ? day.appointments.filter((a) => a.clinicianId === actor.userId).sort((a, b) => a.startsAt.localeCompare(b.startsAt)) : []),
    [day, actor.userId],
  )
  const { current, next, waiting } = currentAndNext(mine)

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
    setSelectedId(target.id)
    document.getElementById(`mine-${target.id}`)?.focus()
  }

  const selected = mine.find((a) => a.id === selectedId) ?? null

  return (
    <div className="consult">
      <DayHeader title={dental ? "Dental room" : "Consulting room"} date={date} onDate={setDate} feed={feed} />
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
              <NowNextCard label="With you now" appointment={current} now={now} onOpen={setSelectedId} />
              <NowNextCard label="Next waiting" appointment={next} now={now} onOpen={setSelectedId} extra={waiting.length > 1 ? `${waiting.length - 1} more waiting` : undefined} />
            </div>
            <h2 className="myday-title">My day</h2>
            {visible.length === 0 ? (
              <Empty title="No patients booked with you" />
            ) : (
              <ul className="myday-list">
                {visible.map((a) => {
                  const status = appointmentStatus[a.status]
                  return (
                    <li key={a.id}>
                      <button
                        id={`mine-${a.id}`}
                        type="button"
                        className={`myday-row ${a.id === selectedId ? "is-selected" : ""}`}
                        aria-current={a.id === selectedId ? "true" : undefined}
                        onClick={() => setSelectedId(a.id)}
                      >
                        <span className="num">{practiceTime(a.startsAt)}</span>
                        <span className="myday-name">{patientFileName(a.patient)}</span>
                        <Badge tone={status.tone}>
                          {status.label}
                          {a.status === "arrived" && a.arrivedAt ? `, ${waitText(a, now)}` : ""}
                        </Badge>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
            <WorkCounts actor={actor} />
          </nav>
          {selected ? (
            <Encounter key={selected.id} appointment={selected} day={day} dental={dental} onChanged={feed.refresh} hasCurrent={Boolean(current && current.id !== selected.id)} />
          ) : (
            <div className="encounter">
              <Empty title="Choose a patient">Select a patient from your day to open the visit.</Empty>
            </div>
          )}
        </div>
      )}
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

function Encounter({ appointment, day, dental, onChanged, hasCurrent }: { appointment: Appointment; day: Day; dental: boolean; onChanged: () => void; hasCurrent: boolean }) {
  const action = useAction()
  const toast = useToast()
  const [confirmEnd, setConfirmEnd] = useState(false)
  const [chartKey, setChartKey] = useState(0)
  const status = appointmentStatus[appointment.status]
  const p = appointment.patient
  const today = practiceToday()
  const encounterId = appointment.encounterId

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
            <span className="pinned-rec" title="Audio capture arrives in Phase 2">
              Manual note, not recording
            </span>
          </div>
          <div className="pinned-actions">
            {appointment.status === "arrived" ? (
                <Button variant="primary" onClick={start} pending={action.pending === "start"} disabled={day.date !== today || hasCurrent}>
                Start consultation
              </Button>
            ) : null}
            {appointment.status === "in_consultation" ? (
              <Button variant="primary" onClick={() => setConfirmEnd(true)}>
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
            <EncounterRecord encounterId={encounterId} patient={p} dental={dental} onSigned={() => setChartKey((k) => k + 1)} />
            <ChargePanel encounterId={encounterId} checkout={appointment.status === "ready_for_checkout" || appointment.status === "closed"} />
          </div>
        ) : null}
      </section>
      <aside className="chart-pane" aria-label="Patient file">
        {!encounterId ? (
          <Empty title="The patient file opens when you start the visit" />
        ) : (
          <ChartPanel patientId={p.id} encounterId={encounterId} refreshKey={chartKey} />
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
