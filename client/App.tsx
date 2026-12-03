import { useCallback, useEffect, useRef, useState } from "react"
import type { Actor, Role } from "../shared/api"
import { AcceptInvitation, SignIn } from "./auth/AuthScreens"
import { CheckoutWorkspace } from "./checkout/Checkout"
import { ConsultingRoom } from "./consult/ConsultingRoom"
import { Button, Kbd, Loading, ToastProvider, useToast } from "./components/ui"
import type { CapturePhase } from "./consult/RecordingPanel"
import { FrontDesk } from "./frontdesk/FrontDesk"
import { FinanceWorkspace } from "./finance/Finance"
import { api, ApiError, SESSION_EVENT } from "./lib/api"
import { authClient } from "./lib/auth"
import { staffRoles } from "./lib/format"
import { useHashRoute, useShortcuts } from "./lib/hooks"
import { ResultsWorkspace } from "./results/Results"
import { SchemeWorkspace } from "./scheme/Scheme"
import { TeamWorkspace } from "./team/Team"

type SessionState =
  | { status: "loading" }
  | { status: "signed_out" }
  | { status: "mfa_required" }
  | { status: "error"; message: string }
  | { status: "ready"; actor: Actor }

export type WorkspaceId = "frontdesk" | "consult" | "checkout" | "finance" | "results" | "scheme" | "team"

const WORKSPACES: { id: WorkspaceId; label: string; roles: Role[]; hint: string }[] = [
  { id: "frontdesk", label: "Front desk", roles: ["reception", "billing", "manager"], hint: "Diary and waiting queue" },
  { id: "consult", label: "Consulting room", roles: ["clinician"], hint: "Current patient, notes and charges" },
  { id: "checkout", label: "Checkout", roles: ["reception", "billing"], hint: "Charge slips and biller handover" },
  { id: "finance", label: "Finance", roles: ["finance"], hint: "Balances, collections and receipts" },
  { id: "results", label: "Results", roles: ["clinician", "intake"], hint: "Intake, filing and review" },
  { id: "scheme", label: "Scheme requests", roles: ["clinician", "billing", "sender"], hint: "Medical-aid information requests" },
  { id: "team", label: "Team", roles: ["manager"], hint: "Staff, invitations and diary hours" },
]

const LANDING: [Role, WorkspaceId][] = [
  ["clinician", "consult"],
  ["reception", "frontdesk"],
  ["finance", "finance"],
  ["billing", "checkout"],
  ["intake", "results"],
  ["sender", "scheme"],
  ["manager", "team"],
]

export function workspacesFor(actor: Actor) {
  return WORKSPACES.filter((w) => w.roles.some((r) => actor.roles.includes(r)))
    .map((w) => w.id === "consult" && actor.profession === "dentist" ? { ...w, label: "Dental room" } : w)
}

function useSession() {
  const [state, setState] = useState<SessionState>({ status: "loading" })
  const load = useCallback(async () => {
    try {
      const { actor } = await api.session()
      setState({ status: "ready", actor })
    } catch (e) {
      if (e instanceof ApiError && e.code === "mfa_required") setState({ status: "mfa_required" })
      else if (e instanceof ApiError && e.status === 401) setState({ status: "signed_out" })
      else setState({ status: "error", message: e instanceof Error ? e.message : "The session could not be checked." })
    }
  }, [])
  useEffect(() => {
    void load()
    const onProblem = (event: Event) => {
      const code = (event as CustomEvent<string>).detail
      setState(code === "mfa_required" ? { status: "mfa_required" } : { status: "signed_out" })
    }
    window.addEventListener(SESSION_EVENT, onProblem)
    return () => window.removeEventListener(SESSION_EVENT, onProblem)
  }, [load])
  return [state, load] as const
}

export function App() {
  const [session, reload] = useSession()
  const [path, params, navigate] = useHashRoute()

  if (path === "/accept") {
    return (
      <AcceptInvitation
        initialToken={params.get("token") ?? ""}
        onAccepted={() => {
          navigate("/")
          void reload()
        }}
      />
    )
  }

  if (session.status === "loading") {
    return (
      <main className="auth">
        <Loading label="Checking your session" />
      </main>
    )
  }
  if (session.status === "error") {
    return (
      <main className="auth">
        <div className="auth-card">
          <h1>PracticeRelay is unavailable</h1>
          <p>{session.message}</p>
          <Button variant="primary" onClick={() => void reload()}>
            Try again
          </Button>
        </div>
      </main>
    )
  }
  if (session.status !== "ready") {
    return <SignIn key={session.status} mfaRequired={session.status === "mfa_required"} onSignedIn={reload} />
  }

  return (
    <ToastProvider>
      <Shell actor={session.actor} path={path} params={params} navigate={navigate} />
    </ToastProvider>
  )
}

function Shell({
  actor,
  path,
  params,
  navigate,
}: {
  actor: Actor
  path: string
  params: URLSearchParams
  navigate: (path: string) => void
}) {
  const available = workspacesFor(actor)
  const landing = LANDING.find(([role]) => actor.roles.includes(role))?.[1] ?? available[0]?.id
  const requested = path.replace(/^\//, "") as WorkspaceId
  const [capture, setCapture] = useState<CapturePhase>("idle")
  const toast = useToast()
  const current = available.find((w) => w.id === (capture === "idle" ? requested : "consult")) ?? available.find((w) => w.id === landing)
  const [helpOpen, setHelpOpen] = useState(false)
  const mainRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (current && requested !== current.id) navigate(`/${current.id}`)
  }, [current, requested, navigate])

  useShortcuts(
    {
      ...Object.fromEntries(available.map((w, i) => [String(i + 1), () => navigate(`/${w.id}`)])),
      "?": () => setHelpOpen(true),
    },
    !helpOpen,
  )

  const signOut = async () => {
    if (capture !== "idle") {
      toast("Save or discard the recording before signing out.", "error")
      return
    }
    await authClient.signOut()
    window.location.hash = "/"
    window.location.reload()
  }

  return (
    <div className="shell">
      <a className="skip" href="#main">
        Skip to workspace
      </a>
      <nav className="rail" aria-label="Workspaces">
        <div className="rail-brand">
          <span className="brand-mark" aria-hidden="true">
            PR
          </span>
          <span className="rail-practice">
            <strong>{actor.practiceName}</strong>
            <span>PracticeRelay</span>
          </span>
        </div>
        <ul className="rail-list">
          {available.map((w, i) => (
            <li key={w.id}>
              <a
                href={`#/${w.id}`}
                className="rail-link"
                aria-current={current?.id === w.id ? "page" : undefined}
                title={`${w.hint}. Shortcut ${i + 1}.`}
              >
                <span className="rail-label">{w.label}</span>
                <span className="rail-hint">{w.hint}</span>
                <Kbd>{i + 1}</Kbd>
              </a>
            </li>
          ))}
        </ul>
        <div className="rail-user">
          <p className="rail-name">{actor.name}</p>
          <p className="rail-roles">{staffRoles(actor)}</p>
          <div className="row-actions">
            <Button size="sm" variant="quiet" onClick={() => setHelpOpen(true)} shortcut="?">
              Shortcuts
            </Button>
            <Button size="sm" variant="quiet" onClick={signOut}>
              Sign out
            </Button>
          </div>
        </div>
      </nav>
      <main id="main" ref={mainRef} className="workspace" tabIndex={-1}>
        {!current ? (
          <div className="section">
            <h1>No workspace for your role</h1>
            <p>Ask your practice manager to assign a role to your account.</p>
          </div>
        ) : current.id === "frontdesk" ? (
          <FrontDesk actor={actor} params={params} />
        ) : current.id === "consult" ? (
          <ConsultingRoom actor={actor} capture={capture} onCapture={setCapture} />
        ) : current.id === "checkout" ? (
          <CheckoutWorkspace actor={actor} />
        ) : current.id === "finance" ? (
          <FinanceWorkspace />
        ) : current.id === "results" ? (
          <ResultsWorkspace actor={actor} />
        ) : current.id === "scheme" ? (
          <SchemeWorkspace actor={actor} />
        ) : (
          <TeamWorkspace actor={actor} />
        )}
      </main>
      <ShortcutHelp open={helpOpen} onClose={() => setHelpOpen(false)} workspaces={available.map((w) => w.label)} />
    </div>
  )
}

function ShortcutHelp({ open, onClose, workspaces }: { open: boolean; onClose: () => void; workspaces: string[] }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) d.showModal()
    if (!open && d.open) d.close()
  }, [open])
  const rows: [string, string][] = [
    ...workspaces.map((w, i): [string, string] => [String(i + 1), `Open ${w}`]),
    ["/", "Find a patient (front desk)"],
    ["b", "Book an appointment (front desk)"],
    ["w", "Add a walk-in (front desk)"],
    ["j / k", "Next or previous row in the waiting queue or list"],
    ["c", "Check in the selected patient (front desk)"],
    ["t", "Jump to today (diary)"],
    ["[ / ]", "Previous or next day (diary)"],
    ["r", "Refresh now"],
    ["Ctrl+S", "Save the note draft (consulting room)"],
    ["Esc", "Close a panel or dialog"],
  ]
  return (
    <dialog ref={ref} className="dialog" aria-labelledby="shortcut-title" onClose={onClose} onCancel={onClose}>
      <h2 id="shortcut-title">Keyboard shortcuts</h2>
      <table className="shortcut-table">
        <tbody>
          {rows.map(([key, label]) => (
            <tr key={key}>
              <th scope="row">
                <Kbd>{key}</Kbd>
              </th>
              <td>{label}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="dialog-actions">
        <Button variant="primary" onClick={onClose} autoFocus>
          Close
        </Button>
      </div>
    </dialog>
  )
}
