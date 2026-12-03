import { useEffect, useRef, useState } from "react"
import { recordingDisclosure, recordingMaxBytes, recordingMimeTypes } from "../../shared/recording"
import { Badge, Button, ConfirmDialog, ErrorNote, InfoNote, Section } from "../components/ui"
import { api, errorMessage } from "../lib/api"
import { useAction, useLoad } from "../lib/hooks"
import { practiceDateTime } from "../lib/time"

export const captureLabels = {
  opening: "Starting microphone",
  recording: "Recording",
  paused: "Recording paused",
  stopping: "Stopping microphone",
  unsaved: "Audio needs saving",
} as const

export type CapturePhase = keyof typeof captureLabels | "idle"
const maximumCaptureTime = 30 * 60_000

export function RecordingPanel({ encounterId, ongoing, onPhase }: {
  encounterId: string; ongoing: boolean; onPhase: (phase: CapturePhase) => void
}) {
  const loaded = useLoad(() => api.recording(encounterId), [encounterId])
  const action = useAction()
  const [agreed, setAgreed] = useState(false)
  const [phase, setPhase] = useState<CapturePhase>("idle")
  const [draft, setDraft] = useState<{ blob: Blob; consentId: string } | null>(null)
  const [playback, setPlayback] = useState<Blob | null>(null)
  const [url, setUrl] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<"discard" | "withdraw" | null>(null)
  const [withdrawalPending, setWithdrawalPending] = useState(false)
  const recorder = useRef<MediaRecorder | null>(null)
  const consentUsed = useRef<string | null>(null)
  const started = useRef<number | null>(null)
  const discard = useRef(false)
  const disposed = useRef(false)
  const cancelOpening = useRef<(() => void) | null>(null)
  const consent = loaded.data?.consent
  const savedAt = loaded.data?.savedAt
  const active = phase === "recording" || phase === "paused"
  const needsConsent = consent?.status !== "granted"

  useEffect(() => { onPhase(phase) }, [onPhase, phase])
  useEffect(() => {
    disposed.current = false
    return () => {
      disposed.current = true
      cancelOpening.current?.()
      const current = recorder.current
      if (current?.state !== "inactive") current?.stop()
      current?.stream.getTracks().forEach((track) => track.stop())
      onPhase("idle")
    }
  }, [onPhase])

  useEffect(() => {
    if (!playback) { setUrl(null); return }
    const next = URL.createObjectURL(playback)
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [playback])

  useEffect(() => {
    if (phase === "idle") return
    const prevent = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", prevent)
    return () => window.removeEventListener("beforeunload", prevent)
  }, [phase])

  useEffect(() => {
    if (!active && !draft && !playback) return
    const timer = setInterval(() => void loaded.reload(), 5000)
    return () => clearInterval(timer)
  }, [active, draft, playback, loaded.reload])

  useEffect(() => {
    if (!loaded.data) return
    if (consent?.status === "granted" && (!consentUsed.current || consent.id === consentUsed.current)) return
    const current = recorder.current
    if (current && current.state !== "inactive") {
      discard.current = true
      current.stop()
      current.stream.getTracks().forEach((track) => track.stop())
    }
    if (draft || active) setNotice("Recording consent changed. Unsaved audio was discarded.")
    setDraft(null)
    setPlayback(null)
    if (draft || active) setPhase("idle")
    // React only to a fresh server response. Starting a microphone locally
    // must not interpret the previous GET response as a withdrawal.
  }, [loaded.data])

  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => {
      if (started.current !== null && Date.now() - started.current >= maximumCaptureTime) {
        setNotice("Recording reached 30 minutes. Play back or save the captured audio.")
        stop()
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [active])

  useEffect(() => {
    if (ongoing || !active) return
    setNotice("The consultation ended. Save or discard the audio already captured.")
    stop()
  }, [ongoing, active])

  function stop(drop = false) {
    discard.current = drop
    const current = recorder.current
    if (!current || current.state === "inactive") return
    setPhase("stopping")
    current.stop()
    if (drop) current.stream.getTracks().forEach((track) => track.stop())
  }

  async function start() {
    if (phase !== "idle" || action.pending || (needsConsent && !agreed)) return
    setPhase("opening")
    setNotice(null)
    const result = await action.run("start", async () => {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        throw new Error("Microphone recording is unavailable in this browser.")
      }
      const mimeType = recordingMimeTypes.find((mime) => MediaRecorder.isTypeSupported(mime))
      if (!mimeType) throw new Error("This browser cannot produce a supported audio format.")
      const permission = needsConsent ? (await api.setRecordingConsent(encounterId, "granted")).consent : consent
      if (!permission || permission.status !== "granted") throw new Error("Confirm consent before opening the microphone.")
      let cancelled = false
      let timeout: ReturnType<typeof setTimeout> | undefined
      const interrupted = new Promise<never>((_resolve, reject) => {
        cancelOpening.current = () => {
          cancelled = true
          reject(new Error("Microphone request cancelled. You can continue with the written note."))
        }
        timeout = setTimeout(() => {
          cancelled = true
          reject(new Error("The microphone did not respond. Check the browser’s microphone permission and try again."))
        }, 45_000)
      })
      let stream: MediaStream
      try {
        stream = await Promise.race([
          navigator.mediaDevices.getUserMedia({ audio: true }).then((input) => {
            if (cancelled || disposed.current) input.getTracks().forEach((track) => track.stop())
            return input
          }),
          interrupted,
        ])
      } finally {
        clearTimeout(timeout)
        cancelOpening.current = null
      }
      if (disposed.current) { stream.getTracks().forEach((track) => track.stop()); return false }
      try {
        const capture = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 32000 })
        const chunks: Blob[] = []
        let size = 0
        discard.current = false
        consentUsed.current = permission.id
        recorder.current = capture
        capture.ondataavailable = ({ data }) => {
          if (!data.size) return
          if (size + data.size <= recordingMaxBytes) {
            chunks.push(data)
            size += data.size
            return
          }
          setNotice("The recorder reached the file limit. Play back the captured portion before saving it.")
          stop()
        }
        capture.onstop = () => {
          stream.getTracks().forEach((track) => track.stop())
          recorder.current = null
          started.current = null
          if (disposed.current) return
          if (discard.current || !size) {
            if (!discard.current) setNotice("The microphone stopped before any audio was captured. Try recording again.")
            setPhase("idle")
            return
          }
          const blob = new Blob(chunks, { type: mimeType })
          setDraft({ blob, consentId: permission.id })
          setPlayback(blob)
          setPhase("unsaved")
        }
        const interrupted = () => {
          if (disposed.current || capture.state === "inactive") return
          setNotice("The microphone stopped unexpectedly. Check the captured audio before saving.")
          stop()
        }
        capture.onerror = interrupted
        stream.getAudioTracks().forEach((track) => track.addEventListener("ended", interrupted))
        capture.start(1000)
        started.current = Date.now()
        setPhase("recording")
        return true
      } catch (error) {
        stream.getTracks().forEach((track) => track.stop())
        recorder.current = null
        throw error
      }
    })
    if (!disposed.current) {
      if (!result) setPhase("idle")
      await loaded.reload()
    }
  }

  function togglePause() {
    const current = recorder.current
    if (!current) return
    try {
      if (current.state === "recording") { current.pause(); setPhase("paused") }
      else if (current.state === "paused") { current.resume(); setPhase("recording") }
    } catch (error) { setNotice(errorMessage(error)) }
  }

  async function save() {
    if (!draft) return
    const result = await action.run("save", () => api.saveRecording(encounterId, draft.consentId, draft.blob))
    if (result) {
      setDraft(null)
      setPhase("idle")
      await loaded.reload()
    }
  }

  async function choose(status: "declined" | "withdrawn") {
    if (status === "withdrawn") {
      setWithdrawalPending(true)
      stop(true)
      setDraft(null)
      setPlayback(null)
      setAgreed(false)
      consentUsed.current = null
      if (!active) setPhase("idle")
    }
    const result = await action.run(status, () => api.setRecordingConsent(encounterId, status))
    if (result) {
      await loaded.reload()
      setWithdrawalPending(false)
    }
  }

  const canStart = ongoing && phase === "idle" && !savedAt && !withdrawalPending && loaded.data && !loaded.data.cleanupPending
  const recordingControls = active || phase === "stopping"
  return (
    <Section title="Consultation recording" headingLevel={3} className="recording-panel">
      <ErrorNote error={action.error ?? loaded.error} onDismiss={action.error ? action.clear : undefined} />
      {notice && <InfoNote tone="warn">{notice}</InfoNote>}
      {canStart && needsConsent && (
        <label className="check">
          <input type="checkbox" checked={agreed} onChange={(event) => setAgreed(event.target.checked)} />
          {recordingDisclosure}
        </label>
      )}
      {consent?.status === "declined" && <p className="small muted">The patient declined recording.</p>}
      {consent?.status === "withdrawn" && <p className="small muted">Consent withdrawn. Playback is unavailable.</p>}
      {loaded.data?.cleanupPending && <Button onClick={() => void choose("withdrawn")} pending={action.pending === "withdrawn"}>Retry recording removal</Button>}
      {savedAt && <p className="small muted">Saved {practiceDateTime(savedAt)}</p>}
      {recordingControls && <Badge tone={phase === "recording" ? "alert" : "waiting"}>{captureLabels[phase]}</Badge>}
      <div className="row-actions">
        {canStart && (
          <Button variant="primary" onClick={() => void start()} pending={action.pending === "start"} disabled={(needsConsent && !agreed) || Boolean(action.pending)}>{needsConsent ? "Confirm consent and start" : "Start recording"}</Button>
        )}
        {phase === "opening" && <Button onClick={() => cancelOpening.current?.()}>Cancel microphone request</Button>}
        {canStart && needsConsent && consent?.status !== "declined" && (
          <Button onClick={() => void choose("declined")} pending={action.pending === "declined"} disabled={Boolean(action.pending)}>Do not record</Button>
        )}
        {active && <>
          <Button onClick={togglePause}>{phase === "paused" ? "Resume" : "Pause"}</Button>
          <Button onClick={() => stop()} variant="primary">Stop recording</Button>
        </>}
        {draft && <>
          <Button variant="primary" onClick={() => void save()} pending={action.pending === "save"} disabled={Boolean(action.pending)}>Save recording</Button>
          <Button onClick={() => setConfirm("discard")} disabled={Boolean(action.pending)}>Discard audio</Button>
        </>}
        {savedAt && !playback && !withdrawalPending && <Button onClick={async () => {
          const result = await action.run("play", () => api.loadRecording(encounterId))
          if (result) setPlayback(result)
        }} pending={action.pending === "play"}>Load playback</Button>}
        {consent?.status === "granted" && phase !== "opening" && phase !== "stopping" && (
          <Button variant="quiet" onClick={() => setConfirm("withdraw")} disabled={Boolean(action.pending)}>Withdraw consent</Button>
        )}
        {loaded.error && <Button onClick={() => void loaded.reload()} disabled={loaded.loading}>Refresh recording status</Button>}
      </div>
      {url && <audio controls controlsList="nodownload" preload="metadata" src={url} aria-label="Consultation recording playback" />}
      <ConfirmDialog open={Boolean(confirm)} title={confirm === "withdraw" ? "Withdraw recording consent?" : "Discard this audio?"}
        danger confirmLabel={confirm === "withdraw" ? "Withdraw consent" : "Discard audio"} onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (confirm === "withdraw") void choose("withdrawn")
          else { setDraft(null); setPlayback(null); setPhase("idle") }
          setConfirm(null)
        }}>
        <p>{confirm === "withdraw" ? "This stops capture and disables playback. PracticeRelay removes the stored audio after it records the withdrawal." : "This unsaved audio will be cleared from the browser."}</p>
      </ConfirmDialog>
    </Section>
  )
}
