import type { ReactNode } from "react"
import { freshness, useNow, useShortcuts, type DayFeed } from "../lib/hooks"
import { formatDayLong, practiceClock, practiceToday, shiftDate } from "../lib/time"
import { Button } from "./ui"

export function Freshness({ feed }: { feed: DayFeed }) {
  const now = useNow(1000)
  const state = freshness(feed, now)
  const since = feed.confirmedAt ? practiceClock(new Date(feed.confirmedAt)) : null
  const text =
    state === "live"
      ? `Live, updated ${since}`
      : state === "stale"
        ? `Not updated since ${since}. ${feed.error ? feed.error.message : "Retrying."}`
        : state === "offline"
          ? feed.error?.message ?? "The diary could not be loaded."
          : "Loading the day"
  return (
    <div className={`fresh fresh-${state}`} role="status" aria-live={state === "live" ? "off" : "polite"}>
      <span className="fresh-dot" aria-hidden="true" />
      <span className="fresh-text">{text}</span>
      {state !== "live" && state !== "loading" ? (
        <Button size="sm" onClick={feed.refresh} pending={feed.refreshing}>
          Retry now
        </Button>
      ) : null}
    </div>
  )
}

export function DayHeader({
  title,
  date,
  onDate,
  feed,
  actions,
}: {
  title: string
  date: string
  onDate: (date: string) => void
  feed: DayFeed
  actions?: ReactNode
}) {
  const today = practiceToday()
  useShortcuts({
    "[": () => onDate(shiftDate(date, -1)),
    "]": () => onDate(shiftDate(date, 1)),
    t: () => onDate(practiceToday()),
    r: () => feed.refresh(),
  })
  return (
    <header className="dayhead">
      <div className="dayhead-title">
        <h1>{title}</h1>
        <p className="dayhead-date">
          {formatDayLong(date)}
          {date === today ? <span className="today-tag">Today</span> : null}
        </p>
      </div>
      <div className="daynav" role="group" aria-label="Choose day">
        <Button size="sm" onClick={() => onDate(shiftDate(date, -1))} shortcut="[">
          Previous
        </Button>
        <label className="sr-only" htmlFor="day-picker">
          Diary date
        </label>
        <input id="day-picker" type="date" value={date} onChange={(e) => e.target.value && onDate(e.target.value)} />
        <Button size="sm" onClick={() => onDate(today)} disabled={date === today} shortcut="t">
          Today
        </Button>
        <Button size="sm" onClick={() => onDate(shiftDate(date, 1))} shortcut="]">
          Next
        </Button>
      </div>
      <Freshness feed={feed} />
      {actions ? <div className="dayhead-actions">{actions}</div> : null}
    </header>
  )
}
