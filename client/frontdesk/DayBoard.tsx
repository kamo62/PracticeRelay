import { useEffect, useMemo, useRef } from "react"
import type { Appointment, Day } from "../../shared/api"
import { Badge, Empty } from "../components/ui"
import { appointmentStatus, patientFileName, professionLabel } from "../lib/format"
import { minutesToClock, practiceMinutes, practiceTime } from "../lib/time"
import { nextAction, waitText } from "./queue"

const PX_PER_MIN = 2.4
const SLOT_MIN = 15

type Placed = { appointment: Appointment; top: number; height: number; lane: number; lanes: number }

/** Lay out appointments in one clinician column, splitting width only where bookings overlap (for example walk-ins). */
function place(appointments: Appointment[], startMin: number): Placed[] {
  const sorted = [...appointments].sort((a, b) => a.startsAt.localeCompare(b.startsAt))
  const placed: Placed[] = []
  let cluster: Placed[] = []
  let clusterEnd = -1
  const flush = () => {
    const lanes = Math.max(1, ...cluster.map((p) => p.lane + 1))
    for (const p of cluster) p.lanes = lanes
    cluster = []
  }
  for (const appointment of sorted) {
    const s = practiceMinutes(appointment.startsAt)
    const e = Math.max(s + 5, practiceMinutes(appointment.endsAt))
    if (s >= clusterEnd) flush()
    const used = new Set(cluster.filter((p) => (p.top + p.height) / PX_PER_MIN + startMin > s).map((p) => p.lane))
    let lane = 0
    while (used.has(lane)) lane += 1
    const item: Placed = { appointment, top: (s - startMin) * PX_PER_MIN, height: (e - s) * PX_PER_MIN, lane, lanes: 1 }
    cluster.push(item)
    placed.push(item)
    clusterEnd = Math.max(clusterEnd, e)
  }
  flush()
  return placed
}

export function dayRange(day: Day): [number, number] {
  const starts = [7 * 60, ...day.availability.map((a) => practiceMinutes(a.beginsAt)), ...day.appointments.map((a) => practiceMinutes(a.startsAt))]
  const ends = [17 * 60, ...day.availability.map((a) => practiceMinutes(a.endsAt)), ...day.appointments.map((a) => practiceMinutes(a.endsAt))]
  return [Math.floor(Math.min(...starts) / 60) * 60, Math.min(24 * 60, Math.ceil(Math.max(...ends) / 60) * 60)]
}

export function DayGrid({
  day,
  now,
  isToday,
  selectedId,
  showCancelled,
  onSelect,
  onSlot,
}: {
  day: Day
  now: number
  isToday: boolean
  selectedId: string | null
  showCancelled: boolean
  onSelect: (id: string) => void
  onSlot?: (clinicianId: string, time: string) => void
}) {
  const [startMin, endMin] = useMemo(() => dayRange(day), [day])
  const scrollRef = useRef<HTMLDivElement>(null)
  const nowMin = practiceMinutes(new Date(now))
  const names = new Map(day.clinicians.map((c) => [c.id, c.name]))

  useEffect(() => {
    // Bring the current time into view once per day change.
    const el = scrollRef.current
    if (!el || !isToday) return
    el.scrollTop = Math.max(0, (nowMin - startMin - 60) * PX_PER_MIN)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [day.date, isToday])

  if (day.clinicians.length === 0) {
    return <Empty title="No clinicians on this diary">A practice manager adds clinicians and their hours from the Team workspace.</Empty>
  }

  const hours: number[] = []
  for (let m = startMin; m < endMin; m += 60) hours.push(m)
  const height = (endMin - startMin) * PX_PER_MIN

  return (
    <div className="grid-wrap" ref={scrollRef}>
      <div className="grid" style={{ gridTemplateColumns: `4rem repeat(${day.clinicians.length}, minmax(11rem, 1fr))` }}>
        <div className="grid-corner" aria-hidden="true" />
        {day.clinicians.map((c) => {
          const active = day.appointments.filter((a) => a.clinicianId === c.id)
          const waiting = active.filter((a) => a.status === "arrived").length
          const withPatient = active.find((a) => a.status === "in_consultation")
          return (
            <div key={c.id} className="grid-colhead">
              <strong title={`${c.name} (${professionLabel[c.profession]})`}>{c.name}</strong>
              <span>
                {professionLabel[c.profession]} · {withPatient ? `With ${withPatient.patient.firstName} ${withPatient.patient.lastName}` : "Free"}
                {waiting ? `, ${waiting} waiting` : ""}
              </span>
            </div>
          )
        })}
        <div className="grid-times" style={{ height }} aria-hidden="true">
          {hours.map((m) => (
            <span key={m} style={{ top: (m - startMin) * PX_PER_MIN }}>
              {minutesToClock(m)}
            </span>
          ))}
        </div>
        {day.clinicians.map((c) => {
          const windows = day.availability.filter((a) => a.clinicianId === c.id)
          const appointments = day.appointments.filter(
            (a) => a.clinicianId === c.id && (showCancelled || (a.status !== "cancelled" && a.status !== "no_show")),
          )
          return (
            <div
              key={c.id}
              className="grid-col"
              style={{ height }}
              role="group"
              aria-label={`${c.name}, ${appointments.length} appointments`}
              onClick={(e) => {
                if (!onSlot || e.target !== e.currentTarget) return
                const y = e.clientY - e.currentTarget.getBoundingClientRect().top
                const minute = startMin + Math.floor(y / PX_PER_MIN / SLOT_MIN) * SLOT_MIN
                onSlot(c.id, minutesToClock(minute))
              }}
            >
              {windows.length === 0 ? <div className="grid-off" style={{ top: 0, height }} aria-hidden="true" /> : null}
              {windows.map((w, i) => {
                const b = practiceMinutes(w.beginsAt)
                const e = practiceMinutes(w.endsAt)
                return (
                  <div key={i} aria-hidden="true">
                    {i === 0 && b > startMin ? <div className="grid-off" style={{ top: 0, height: (b - startMin) * PX_PER_MIN }} /> : null}
                    {i === windows.length - 1 && e < endMin ? (
                      <div className="grid-off" style={{ top: (e - startMin) * PX_PER_MIN, height: (endMin - e) * PX_PER_MIN }} />
                    ) : null}
                  </div>
                )
              })}
              {place(appointments, startMin).map(({ appointment: a, top, height: h, lane, lanes }) => {
                const status = appointmentStatus[a.status]
                const wait = waitText(a, now)
                return (
                  <button
                    key={a.id}
                    type="button"
                    className={`appt tone-${status.tone} ${selectedId === a.id ? "is-selected" : ""} ${h < 32 ? "is-short" : ""}`}
                    style={{ top, height: Math.max(h - 2, 18), left: `calc(${(lane / lanes) * 100}% + 3px)`, width: `calc(${100 / lanes}% - 6px)` }}
                    aria-pressed={selectedId === a.id}
                    aria-label={`${practiceTime(a.startsAt)} to ${practiceTime(a.endsAt)}, ${patientFileName(a.patient)}, ${status.label}${a.walkIn ? ", walk-in" : ""}. ${nextAction(a, now, names.get(a.clinicianId) ?? "clinician", isToday)}`}
                    onClick={() => onSelect(a.id)}
                  >
                    <span className="appt-line">
                      <span className="appt-time">{practiceTime(a.startsAt)}</span>
                      <span className="appt-name">{patientFileName(a.patient)}</span>
                    </span>
                    <span className="appt-status">
                      {status.label}
                      {wait && a.status === "arrived" ? `, ${wait}` : ""}
                      {a.walkIn ? ", walk-in" : ""}
                    </span>
                  </button>
                )
              })}
            </div>
          )
        })}
        {isToday && nowMin >= startMin && nowMin <= endMin ? (
          <div className="nowline" style={{ top: `calc(var(--grid-head) + ${(nowMin - startMin) * PX_PER_MIN}px)` }} aria-hidden="true">
            <span>{minutesToClock(nowMin)}</span>
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** The keyboard and screen-reader friendly view of the same day. */
export function DayList({
  day,
  now,
  isToday,
  selectedId,
  showCancelled,
  onSelect,
}: {
  day: Day
  now: number
  isToday: boolean
  selectedId: string | null
  showCancelled: boolean
  onSelect: (id: string) => void
}) {
  const names = new Map(day.clinicians.map((c) => [c.id, `${c.name} (${professionLabel[c.profession]})`]))
  const rows = day.appointments
    .filter((a) => showCancelled || (a.status !== "cancelled" && a.status !== "no_show"))
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
  if (rows.length === 0) return <Empty title="No appointments on this day">Press B to book the first one.</Empty>
  return (
    <div className="table-wrap">
      <table className="table">
        <caption className="sr-only">Appointments for the day, in time order</caption>
        <thead>
          <tr>
            <th scope="col">Time</th>
            <th scope="col">Patient</th>
            <th scope="col">Clinician</th>
            <th scope="col">Status</th>
            <th scope="col">Wait</th>
            <th scope="col">Next action</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((a) => {
            const status = appointmentStatus[a.status]
            const clinician = names.get(a.clinicianId) ?? "Unassigned"
            return (
              <tr key={a.id} className={selectedId === a.id ? "is-selected" : undefined}>
                <td className="num">
                  {practiceTime(a.startsAt)} to {practiceTime(a.endsAt)}
                </td>
                <td>
                  <button type="button" className="linkish" onClick={() => onSelect(a.id)} aria-pressed={selectedId === a.id}>
                    {patientFileName(a.patient)}
                  </button>
                  {a.walkIn ? <span className="tag">Walk-in</span> : null}
                </td>
                <td>{clinician}</td>
                <td>
                  <Badge tone={status.tone}>{status.label}</Badge>
                </td>
                <td className="num">{a.status === "arrived" ? waitText(a, now) : ""}</td>
                <td>{nextAction(a, now, clinician, isToday)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
