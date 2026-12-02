import { useState, type FormEvent, type ReactNode } from "react"
import { api, errorMessage } from "../lib/api"
import { authClient, groupSecret, totpSecret } from "../lib/auth"
import { Button, CopyButton, ErrorNote, Field, InfoNote } from "../components/ui"

function AuthFrame({ title, intro, children }: { title: string; intro?: ReactNode; children: ReactNode }) {
  return (
    <main className="auth">
      <div className="auth-card">
        <p className="brand-mark" aria-hidden="true">
          PR
        </p>
        <h1>{title}</h1>
        {intro ? <div className="auth-intro">{intro}</div> : null}
        {children}
      </div>
      <p className="auth-foot">Synthetic records only. Do not enter real patient information.</p>
    </main>
  )
}

type Step = { kind: "password" } | { kind: "totp" } | { kind: "enrol"; password: string | null }

function authError(error: { message?: string; status?: number } | null | undefined, fallback: string): string {
  if (!error) return fallback
  if (error.status === 401) return "The email or password is incorrect."
  return error.message || fallback
}

/**
 * Email and password first. Better Auth returns twoFactorRedirect for enrolled users, who then enter an
 * authenticator code. A user without TOTP gets 403 mfa_required from the session check and enrols here.
 */
export function SignIn({ mfaRequired, onSignedIn }: { mfaRequired: boolean; onSignedIn: () => Promise<void> }) {
  const [step, setStep] = useState<Step>(mfaRequired ? { kind: "enrol", password: null } : { kind: "password" })
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submitPassword = async (e: FormEvent) => {
    e.preventDefault()
    setPending(true)
    setError(null)
    try {
      const result = await authClient.signIn.email({ email: email.trim(), password })
      if (result.error) {
        setError(authError(result.error, "Sign-in failed."))
        return
      }
      const data = result.data as { twoFactorRedirect?: boolean } | null
      if (data?.twoFactorRedirect) {
        setStep({ kind: "totp" })
        return
      }
      try {
        await api.session()
        await onSignedIn()
      } catch (sessionError) {
        const code = (sessionError as { code?: string }).code
        if (code === "mfa_required") setStep({ kind: "enrol", password })
        else setError(errorMessage(sessionError))
      }
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setPending(false)
    }
  }

  if (step.kind === "totp") {
    return (
      <AuthFrame title="Enter your authenticator code" intro={<p>Open your authenticator app and enter the 6-digit code for PracticeRelay.</p>}>
        <TotpCode
          onVerified={onSignedIn}
          onBack={() => {
            setStep({ kind: "password" })
            setPassword("")
          }}
        />
      </AuthFrame>
    )
  }

  if (step.kind === "enrol") {
    return <EnrolTotp password={step.password} onDone={onSignedIn} />
  }

  return (
    <AuthFrame title="Sign in to PracticeRelay" intro={<p>Use the account your practice manager invited.</p>}>
      <form className="stack" onSubmit={submitPassword}>
        <Field label="Email">
          {(id) => (
            <input id={id} type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
          )}
        </Field>
        <Field label="Password">
          {(id) => (
            <input
              id={id}
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
        <ErrorNote error={error} />
        <Button type="submit" variant="primary" pending={pending}>
          Sign in
        </Button>
        <p className="auth-alt">
          Have an invitation? <a href="#/accept">Set your password</a>
        </p>
      </form>
    </AuthFrame>
  )
}

function TotpCode({ onVerified, onBack, submitLabel = "Verify code" }: { onVerified: () => Promise<void>; onBack?: () => void; submitLabel?: string }) {
  const [code, setCode] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setPending(true)
    setError(null)
    try {
      const result = await authClient.twoFactor.verifyTotp({ code: code.replace(/\s/g, "") })
      if (result.error) {
        setError(result.error.message || "That code did not match. Check the time on your device and try the next code.")
        return
      }
      await onVerified()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setPending(false)
    }
  }
  return (
    <form className="stack" onSubmit={submit}>
      <Field label="Authenticator code">
        {(id) => (
          <input
            id={id}
            className="code-input"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9 ]{6,7}"
            maxLength={7}
            required
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        )}
      </Field>
      <ErrorNote error={error} />
      <div className="row-actions">
        {onBack ? <Button onClick={onBack}>Use another account</Button> : null}
        <Button type="submit" variant="primary" pending={pending}>
          {submitLabel}
        </Button>
      </div>
    </form>
  )
}

function EnrolTotp({ password: knownPassword, onDone }: { password: string | null; onDone: () => Promise<void> }) {
  const [password, setPassword] = useState(knownPassword ?? "")
  const [setup, setSetup] = useState<{ secret: string; issuer: string | null; account: string | null; uri: string; backupCodes: string[] } | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const begin = async (e?: FormEvent) => {
    e?.preventDefault()
    setPending(true)
    setError(null)
    try {
      const result = await authClient.twoFactor.enable({ password })
      if (result.error || !result.data) {
        setError(authError(result.error, "Two-step sign-in could not be started."))
        return
      }
      const data = result.data as { totpURI: string; backupCodes?: string[] }
      setSetup({ ...totpSecret(data.totpURI), uri: data.totpURI, backupCodes: data.backupCodes ?? [] })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setPending(false)
    }
  }

  const signOut = async () => {
    await authClient.signOut()
    window.location.reload()
  }

  if (!setup) {
    return (
      <AuthFrame
        title="Set up two-step sign-in"
        intro={<p>Every PracticeRelay account uses an authenticator app. Confirm your password to create your setup key.</p>}
      >
        <form className="stack" onSubmit={begin}>
          <Field label="Password">
            {(id) => (
              <input
                id={id}
                type="password"
                autoComplete="current-password"
                required
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
          </Field>
          <ErrorNote error={error} />
          <div className="row-actions">
            <Button onClick={signOut}>Sign out</Button>
            <Button type="submit" variant="primary" pending={pending}>
              Create setup key
            </Button>
          </div>
        </form>
      </AuthFrame>
    )
  }

  return (
    <AuthFrame
      title="Add PracticeRelay to your authenticator"
      intro={<p>In your authenticator app, add an account by entering this setup key. Then enter the code it shows.</p>}
    >
      <div className="secret-box">
        <span className="secret-label">Setup key</span>
        <code className="secret">{groupSecret(setup.secret)}</code>
        <div className="row-actions">
          <CopyButton text={setup.secret} label="Copy key" />
          <CopyButton text={setup.uri} label="Copy otpauth link" />
        </div>
        <p className="field-hint">
          {setup.issuer ? `Issuer ${setup.issuer}. ` : ""}
          {setup.account ? `Account ${setup.account}. ` : ""}Time-based, 6 digits, 30 seconds.
        </p>
      </div>
      {setup.backupCodes.length ? (
        <details className="backup">
          <summary>Backup codes ({setup.backupCodes.length})</summary>
          <p className="field-hint">Store these somewhere safe. Each one signs you in once if you lose your device.</p>
          <ul className="backup-codes">
            {setup.backupCodes.map((c) => (
              <li key={c}>
                <code>{c}</code>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <TotpCode onVerified={onDone} submitLabel="Finish setup" />
    </AuthFrame>
  )
}

export function AcceptInvitation({ initialToken, onAccepted }: { initialToken: string; onAccepted: () => void }) {
  const [token, setToken] = useState(initialToken)
  const [password, setPassword] = useState("")
  const [confirm, setConfirm] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [accepted, setAccepted] = useState(false)

  const mismatch = confirm.length > 0 && confirm !== password
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (password !== confirm) return
    setPending(true)
    setError(null)
    try {
      await api.acceptInvitation({ token: token.trim(), password })
      setAccepted(true)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setPending(false)
    }
  }

  if (accepted) {
    return (
      <AuthFrame title="Your account is ready">
        <InfoNote tone="ok">
          <p>Sign in with your email and new password. You will then set up your authenticator app.</p>
        </InfoNote>
        <Button variant="primary" onClick={onAccepted}>
          Continue to sign in
        </Button>
      </AuthFrame>
    )
  }

  return (
    <AuthFrame title="Accept your invitation" intro={<p>Paste the invitation token from your practice manager and choose a password.</p>}>
      <form className="stack" onSubmit={submit}>
        <Field label="Invitation token">
          {(id) => <input id={id} required value={token} autoFocus={!initialToken} onChange={(e) => setToken(e.target.value)} />}
        </Field>
        <Field label="New password" hint="Use 12–128 characters.">
          {(id, d) => (
            <input
              id={id}
              aria-describedby={d}
              type="password"
              autoComplete="new-password"
              minLength={12}
              maxLength={128}
              required
              autoFocus={Boolean(initialToken)}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
        <Field label="Repeat password" error={mismatch ? "The passwords do not match." : null}>
          {(id, d) => (
            <input
              id={id}
              aria-describedby={d}
              aria-invalid={mismatch}
              type="password"
              autoComplete="new-password"
              required
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          )}
        </Field>
        <ErrorNote error={error} />
        <div className="row-actions">
          <Button onClick={onAccepted}>Back to sign in</Button>
          <Button type="submit" variant="primary" pending={pending} disabled={mismatch}>
            Accept invitation
          </Button>
        </div>
      </form>
    </AuthFrame>
  )
}
