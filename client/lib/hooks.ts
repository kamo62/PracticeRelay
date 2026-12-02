import { useCallback, useEffect, useRef, useState } from "react"
import type { Day } from "../../shared/api"
import { ApiError, errorMessage, networkError, reportSessionProblem, toApiError } from "./api"

/** A clock that re-renders the caller on an interval, for elapsed waits and the diary now-line. */
export function useNow(intervalMs = 15000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])
  return now
}

export type Loaded<T> = {
  data: T | null
  error: string | null
  loading: boolean
  reload: () => Promise<void>
}

/** Load a resource when the component mounts or a dependency changes. Reload after a confirmed write. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]): Loaded<T> {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const loadRef = useRef(load)
  loadRef.current = load
  const generation = useRef(0)

  const reload = useCallback(async () => {
    const mine = ++generation.current
    setLoading(true)
    try {
      const value = await loadRef.current()
      if (mine !== generation.current) return
      setData(value)
      setError(null)
    } catch (e) {
      if (mine !== generation.current) return
      setError(errorMessage(e))
    } finally {
      if (mine === generation.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    setData(null)
    void reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)

  return { data, error, loading, reload }
}

export type DayFeed = {
  day: Day | null
  error: ApiError | null
  /** Time of the last confirmed response, 200 or 304. */
  confirmedAt: number | null
  failures: number
  refreshing: boolean
  refresh: () => void
}

const POLL_MS = 3000
const MAX_BACKOFF_MS = 30000

/**
 * Keep the practice day fresh while it is on screen. Polls about every 3 seconds with jitter using the
 * last ETag, pauses while the tab is hidden, refreshes on focus, reconnect and after local writes, and backs
 * off after failures. The last confirmed snapshot stays on screen while retrying so the caller can mark it stale.
 */
export function useDay(date: string): DayFeed {
  const [state, setState] = useState<Omit<DayFeed, "refresh">>({
    day: null,
    error: null,
    confirmedAt: null,
    failures: 0,
    refreshing: false,
  })
  const refreshRef = useRef<() => void>(() => {})

  useEffect(() => {
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let inFlight = false
    let again = false
    let failures = 0
    let etag: string | null = null
    let stopped = false
    const controller = new AbortController()
    setState({ day: null, error: null, confirmedAt: null, failures: 0, refreshing: true })

    const schedule = () => {
      clearTimeout(timer)
      if (disposed || stopped || document.visibilityState !== "visible") return
      const base = failures ? Math.min(POLL_MS * 2 ** failures, MAX_BACKOFF_MS) : POLL_MS
      timer = setTimeout(tick, base * (0.85 + Math.random() * 0.3))
    }

    async function tick() {
      clearTimeout(timer)
      if (disposed) return
      if (inFlight) {
        again = true
        return
      }
      inFlight = true
      stopped = false
      setState((s) => ({ ...s, refreshing: true }))
      try {
        let response: Response
        try {
          response = await fetch(`/api/day?date=${encodeURIComponent(date)}`, {
            credentials: "same-origin",
            cache: "no-store",
            headers: etag ? { Accept: "application/json", "If-None-Match": etag } : { Accept: "application/json" },
            signal: controller.signal,
          })
        } catch (e) {
          if (controller.signal.aborted) return
          throw networkError()
        }
        if (response.status === 304) {
          failures = 0
          if (!disposed) setState((s) => ({ ...s, error: null, confirmedAt: Date.now(), failures: 0, refreshing: false }))
        } else if (response.ok) {
          const day = (await response.json()) as Day
          etag = response.headers.get("ETag")
          failures = 0
          if (!disposed) setState({ day, error: null, confirmedAt: Date.now(), failures: 0, refreshing: false })
        } else {
          throw await toApiError(response)
        }
      } catch (e) {
        if (disposed) return
        const error = e instanceof ApiError ? e : networkError()
        failures += 1
        if (error.status === 401 || error.status === 403) {
          // A session or permission problem will not fix itself by retrying.
          stopped = true
          reportSessionProblem(error)
        }
        setState((s) => ({ ...s, error, failures, refreshing: false }))
      } finally {
        inFlight = false
      }
      if (again) {
        again = false
        void tick()
        return
      }
      schedule()
    }

    const onVisible = () => {
      if (document.visibilityState === "visible") void tick()
      else clearTimeout(timer)
    }
    const onFocus = () => void tick()
    document.addEventListener("visibilitychange", onVisible)
    window.addEventListener("focus", onFocus)
    window.addEventListener("online", onFocus)
    refreshRef.current = () => void tick()
    void tick()

    return () => {
      disposed = true
      clearTimeout(timer)
      controller.abort()
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener("focus", onFocus)
      window.removeEventListener("online", onFocus)
    }
  }, [date])

  const refresh = useCallback(() => refreshRef.current(), [])
  return { ...state, refresh }
}

/** Freshness of the day feed. Stale after 10 seconds without a confirmed response. */
export function freshness(feed: DayFeed, now: number): "live" | "stale" | "offline" | "loading" {
  if (!feed.confirmedAt) return feed.error ? "offline" : "loading"
  if (now - feed.confirmedAt > 10000) return "stale"
  return feed.failures > 0 ? "stale" : "live"
}

export function useHashRoute(): [string, URLSearchParams, (path: string) => void] {
  const read = () => {
    const raw = window.location.hash.replace(/^#/, "") || "/"
    const [path, query = ""] = raw.split("?")
    return { path: path || "/", params: new URLSearchParams(query) }
  }
  const [route, setRoute] = useState(read)
  useEffect(() => {
    const onHash = () => setRoute(read())
    window.addEventListener("hashchange", onHash)
    return () => window.removeEventListener("hashchange", onHash)
  }, [])
  const navigate = useCallback((path: string) => {
    window.location.hash = path
  }, [])
  return [route.path, route.params, navigate]
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT"
}

/**
 * Single-key shortcuts that only fire outside text fields and dialogs. Keys are matched against `event.key`.
 */
export function useShortcuts(map: Record<string, (event: KeyboardEvent) => void>, enabled = true) {
  const mapRef = useRef(map)
  mapRef.current = map
  useEffect(() => {
    if (!enabled) return
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
      if (isTypingTarget(event.target)) return
      if (document.querySelector("dialog[open]")) return
      const handler = mapRef.current[event.key]
      if (handler) {
        event.preventDefault()
        handler(event)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [enabled])
}

export function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms)
    return () => clearTimeout(timer)
  }, [value, ms])
  return debounced
}

/** Run a write, keep a pending flag for button feedback and capture the server error for display. */
export function useAction() {
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState<ApiError | Error | null>(null)
  const run = useCallback(async <T,>(key: string, work: () => Promise<T>): Promise<T | undefined> => {
    setPending(key)
    setError(null)
    try {
      return await work()
    } catch (e) {
      setError(e instanceof Error ? e : new Error(errorMessage(e)))
      return undefined
    } finally {
      setPending(null)
    }
  }, [])
  const clear = useCallback(() => setError(null), [])
  return { pending, error, run, clear }
}
