import { useEffect, useMemo, useRef, useState } from "react"
import type { Actor, Appointment, Day, Patient } from "../../shared/api"
import { DayHeader } from "../components/DayHeader"
import { PatientPicker } from "../components/PatientPicker"
import { Badge, Button, Empty, ErrorNote, Loading } from "../components/ui"
import { appointmentStatus, patientFileName } from "../lib/format"
import { useDay, useNow, useShortcuts } from "../lib/hooks"
import { formatCivilDate, practiceTime, practiceToday } from "../lib/time"
import { AppointmentDetail, BookForm, MoveForm, WalkInForm } from "./AppointmentForms"
import { DayGrid, DayList } from "./DayBoard"
import { buildQueue, clinicianNameMap, nextAction, queueGroupLabel, waitText, type QueueGroup } from "./queue"

type Panel =
  | { kind: "overview" }
  | { kind: "detail"; id: string }
  | { kind: "move"; id: string }
  | { kind: "book"; clinicianId?: string; time?: string; patient?: Patient | null }
  | { kind: "walkin"; patient?: Patient | null }
  | { kind: "find" }

function readView(): "grid" | "list" {
  try {
    return localStorage.getItem("pr.frontdesk.view") === "list" ? "list" : "grid"
  } catch {
    return "grid"
  }
}

export function FrontDesk({ actor }: { actor: Actor; params: URLSearchParams }) {
  const [date, setDate] = useState(practiceToday)
  const feed = useDay(date)
  const now = useNow(15000)
  const [panel, setPanel] = useState<Panel>({ kind: "overview" })
  const [view, setView] = useState<"grid" | "list">(readView)
  const [showCancelled, setShowCancelled] = useState(false)
  const canBook = actor.roles.includes("reception")
  const isToday = date === practiceToday()
  const day = feed.day

  const changeView = (next: "grid" | "list") => {
    setView(next)
    try {
      localStorage.setItem("pr.frontdesk.view", next)
    } catch {
      /* the view choice is a convenience only */
    }
  }

  const queue = useMemo(() => (day ? buildQueue(day, now, isToday) : []), [day, now, isToday])
  const queueOrder = useMemo(() => queue.flatMap((g) => g.rows.map((r) => r.id)), [queue])
  const selectedId = panel.kind === "detail" || panel.kind === "move" ? panel.id : null

  const select = (id: string) => setPanel({ kind: "detail", id })
  const moveSelection = (delta: number) => {
    if (!queueOrder.length) return
    const index = selectedId ? queueOrder.indexOf(selectedId) : -1
    const next = queueOrder[Math.min(Math.max(index + delta, 0), queueOrder.length - 1)]!
    select(next)
    requestAnimationFrame(() => document.getElementById(`queue-${next}`)?.focus())
  }

  useShortcuts({
    "/": () => setPanel({ kind: "find" }),
    b: () => canBook && setPanel({ kind: "book" }),
    w: () => canBook && setPanel({ kind: "walkin" }),
    j: () => moveSelection(1),
    k: () => moveSelection(-1),
    c: () => {
      if (!selectedId) return
      setPanel({ kind: "detail", id: selectedId })
      requestAnimationFrame(() => document.getElementById("checkin-identity")?.focus())
    },
    Escape: () => setPanel({ kind: "overview" }),
  })

  const afterWrite = (appointment?: Appointment) => {
    feed.refresh()
    if (appointment) setPanel({ kind: "detail", id: appointment.id })
  }

  const selected = day && selectedId ? day.appointments.find((a) => a.id === selectedId) : undefined

  return (
    <div className="frontdesk">
      <DayHeader
        title="Front desk"
        date={date}
        onDate={(d) => {
          setDate(d)
          setPanel({ kind: "overview" })
        }}
        feed={feed}
        actions={
          canBook ? (
            <>
              <Button size="sm" onClick={() => setPanel({ kind: "find" })} shortcut="/">
                Find patient
              </Button>
              <Button size="sm" onClick={() => setPanel({ kind: "walkin" })} shortcut="w">
                Walk-in
              </Button>
              <Button size="sm" variant="primary" onClick={() => setPanel({ kind: "book" })} shortcut="b">
                Book
              </Button>
            </>
          ) : null
        }
      />
      {!day ? (
        feed.error ? (
          <ErrorNote error={feed.error} />
        ) : (
          <Loading label="Loading the diary" />
        )
      ) : (
        <div className="frontdesk-body">
          <section className="board" aria-labelledby="board-title">
            <header className="board-head">
              <h2 id="board-title">Diary</h2>
              <div className="segmented" role="group" aria-label="Diary layout">
                <button type="button" aria-pressed={view === "grid"} onClick={() => changeView("grid")}>
                  Time grid
                </button>
                <button type="button" aria-pressed={view === "list"} onClick={() => changeView("list")}>
                  List
                </button>
              </div>
              <label className="check check-inline">
                <input type="checkbox" checked={showCancelled} onChange={(e) => setShowCancelled(e.target.checked)} />
                <span>Show cancelled and no-shows</span>
              </label>
            </header>
            {view === "grid" ? (
              <DayGrid
                day={day}
                now={now}
                isToday={isToday}
                selectedId={selectedId}
                showCancelled={showCancelled}
                onSelect={select}
                onSlot={canBook ? (clinicianId, time) => setPanel({ kind: "book", clinicianId, time }) : undefined}
              />
            ) : (
              <DayList day={day} now={now} isToday={isToday} selectedId={selectedId} showCancelled={showCancelled} onSelect={select} />
            )}
          </section>
          <WaitingQueue day={day} queue={queue} now={now} isToday={isToday} selectedId={selectedId} onSelect={select} />
          <aside className="sidepanel" aria-label="Front desk actions">
            {panel.kind === "detail" && selected ? (
              <AppointmentDetail
                key={selected.id}
                day={day}
                appointment={selected}
                now={now}
                canBook={canBook}
                onChanged={() => feed.refresh()}
                onMove={() => setPanel({ kind: "move", id: selected.id })}
                onClose={() => setPanel({ kind: "overview" })}
              />
            ) : panel.kind === "move" && selected ? (
              <MoveForm
                key={selected.id}
                day={day}
                appointment={selected}
                onDone={afterWrite}
                onCancel={() => setPanel({ kind: "detail", id: selected.id })}
              />
            ) : panel.kind === "book" && canBook ? (
              <BookForm
                key={`${panel.clinicianId}-${panel.time}-${panel.patient?.id}`}
                day={day}
                initial={panel}
                onDone={afterWrite}
                onCancel={() => setPanel({ kind: "overview" })}
              />
            ) : panel.kind === "walkin" && canBook ? (
              <WalkInForm day={day} initialPatient={panel.patient} onDone={afterWrite} onCancel={() => setPanel({ kind: "overview" })} />
            ) : panel.kind === "find" ? (
              <FindPatient
                day={day}
                canBook={canBook}
                onBook={(patient) => setPanel({ kind: "book", patient })}
                onWalkIn={(patient) => setPanel({ kind: "walkin", patient })}
                onOpen={select}
                onCancel={() => setPanel({ kind: "overview" })}
              />
            ) : (
              <Overview day={day} queue={queue} now={now} isToday={isToday} onSelect={select} />
            )}
          </aside>
        </div>
      )}
    </div>
  )
}

function WaitingQueue({
  day,
  queue,
  now,
  isToday,
  selectedId,
  onSelect,
}: {
  day: Day
  queue: { group: QueueGroup; rows: Appointment[] }[]
  now: number
  isToday: boolean
  selectedId: string | null
  onSelect: (id: string) => void
}) {
  const names = clinicianNameMap(day)
  const total = queue.reduce((n, g) => n + g.rows.length, 0)
  return (
    <section className="queue" aria-labelledby="queue-title">
      <header className="board-head">
        <h2 id="queue-title">Waiting room</h2>
        <span className="muted">
          {queue.find((g) => g.group === "waiting")?.rows.length ?? 0} waiting
        </span>
      </header>
      {total === 0 ? (
        <Empty title={isToday ? "Nobody is waiting" : "No queue for this day"}>
          {isToday ? "Patients appear here when they are due, checked in or with a clinician." : "The waiting room only tracks today."}
        </Empty>
      ) : (
        <div className="queue-groups">
          {queue
            .filter((g) => g.rows.length)
            .map((g) => (
              <div key={g.group} className={`queue-group group-${g.group}`}>
                <h3>
                  {queueGroupLabel[g.group]} <span className="count">{g.rows.length}</span>
                </h3>
                <ul>
                  {g.rows.map((a) => {
                    const clinician = names.get(a.clinicianId) ?? "Unassigned"
                    const wait = waitText(a, now)
                    const status = appointmentStatus[a.status]
                    return (
                      <li key={a.id}>
                        <button
                          id={`queue-${a.id}`}
                          type="button"
                          className={`queue-row ${selectedId === a.id ? "is-selected" : ""}`}
                          aria-pressed={selectedId === a.id}
                          onClick={() => onSelect(a.id)}
                        >
                          <span className="queue-time">
                            {a.arrivedAt ? (
                              <>
                                <strong>{wait}</strong>
                                <span>in {practiceTime(a.arrivedAt)}</span>
                              </>
                            ) : (
                              <>
                                <strong>{practiceTime(a.startsAt)}</strong>
                                <span>booked</span>
                              </>
                            )}
                          </span>
                          <span className="queue-main">
                            <span className="queue-name">
                              {patientFileName(a.patient)}
                              {a.walkIn ? <span className="tag">Walk-in</span> : null}
                            </span>
                            <span className="queue-next">{nextAction(a, now, clinician, isToday)}</span>
                          </span>
                          <span className="queue-side">
                            <Badge tone={g.group === "late" ? "alert" : status.tone}>{g.group === "late" ? "Late" : status.label}</Badge>
                            <span className="muted">{clinician}</span>
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ))}
        </div>
      )}
      <p className="queue-hint">
        Use <kbd className="kbd">j</kbd> and <kbd className="kbd">k</kbd> to move through the queue.
      </p>
    </section>
  )
}

function Overview({
  day,
  queue,
  now,
  isToday,
  onSelect,
}: {
  day: Day
  queue: { group: QueueGroup; rows: Appointment[] }[]
  now: number
  isToday: boolean
  onSelect: (id: string) => void
}) {
  const active = day.appointments.filter((a) => a.status !== "cancelled" && a.status !== "no_show")
  const count = (s: Appointment["status"]) => day.appointments.filter((a) => a.status === s).length
  const late = queue.find((g) => g.group === "late")?.rows ?? []
  const waiting = queue.find((g) => g.group === "waiting")?.rows ?? []
  const longest = waiting[0]
  return (
    <div className="stack">
      <h2 className="panel-title">Next actions</h2>
      <ul className="tally">
        <li>
          <strong>{active.length}</strong> appointments
        </li>
        <li>
          <strong>{count("arrived")}</strong> waiting
        </li>
        <li>
          <strong>{count("in_consultation")}</strong> with a clinician
        </li>
        <li>
          <strong>{count("ready_for_checkout")}</strong> ready for checkout
        </li>
        <li>
          <strong>{count("closed")}</strong> closed
        </li>
      </ul>
      {isToday && late.length ? (
        <div className="action-block">
          <h3>Resolve late arrivals</h3>
          <ul className="plain-list">
            {late.map((a) => (
              <li key={a.id}>
                <button type="button" className="linkish" onClick={() => onSelect(a.id)}>
                  {patientFileName(a.patient)}, due {practiceTime(a.startsAt)}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {longest ? (
        <div className="action-block">
          <h3>Longest wait</h3>
          <button type="button" className="linkish" onClick={() => onSelect(longest.id)}>
            {patientFileName(longest.patient)}, {waitText(longest, now)}
          </button>
        </div>
      ) : null}
      {count("ready_for_checkout") ? (
        <p>
          <a href="#/checkout">Open checkout</a> for {count("ready_for_checkout")} finished visit{count("ready_for_checkout") === 1 ? "" : "s"}.
        </p>
      ) : null}
      <p className="muted small">Select an appointment or a row in the waiting room for details. Click an empty slot in the grid to book it.</p>
    </div>
  )
}

function FindPatient({
  day,
  canBook,
  onBook,
  onWalkIn,
  onOpen,
  onCancel,
}: {
  day: Day
  canBook: boolean
  onBook: (patient: Patient) => void
  onWalkIn: (patient: Patient) => void
  onOpen: (appointmentId: string) => void
  onCancel: () => void
}) {
  const [patient, setPatient] = useState<Patient | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => inputRef.current?.focus(), [])
  const visits = patient ? day.appointments.filter((a) => a.patient.id === patient.id) : []
  return (
    <div className="stack">
      <h2 className="panel-title">Find a patient</h2>
      <PatientPicker value={patient} onChange={setPatient} allowRegister={canBook} inputRef={inputRef} />
      {patient ? (
        <>
          <p className="muted">Born {formatCivilDate(patient.birthDate)}</p>
          {visits.length ? (
            <ul className="plain-list">
              {visits.map((a) => (
                <li key={a.id}>
                  <button type="button" className="linkish" onClick={() => onOpen(a.id)}>
                    {practiceTime(a.startsAt)} on this day, {appointmentStatus[a.status].label.toLowerCase()}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">No appointment on this day.</p>
          )}
          {canBook ? (
            <div className="row-actions">
              <Button onClick={() => onWalkIn(patient)}>Add as walk-in</Button>
              <Button variant="primary" onClick={() => onBook(patient)}>
                Book appointment
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
      <div className="row-actions">
        <Button variant="quiet" onClick={onCancel}>
          Close
        </Button>
      </div>
    </div>
  )
}
