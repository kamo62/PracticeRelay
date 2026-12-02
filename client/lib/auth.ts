import { createAuthClient } from "better-auth/client"
import { twoFactorClient } from "better-auth/client/plugins"

/** Better Auth runs on the same origin under /api/auth. Public registration is closed, so only sign-in and TOTP are used. */
export const authClient = createAuthClient({
  baseURL: typeof window === "undefined" ? "http://127.0.0.1" : window.location.origin,
  basePath: "/api/auth",
  plugins: [twoFactorClient()],
})

/** Pull the base32 setup key out of an otpauth:// URI so it can be typed into an authenticator app. */
export function totpSecret(totpURI: string): { secret: string; issuer: string | null; account: string | null } {
  try {
    const url = new URL(totpURI)
    const label = decodeURIComponent(url.pathname.replace(/^\/+/, "").replace(/^totp\//, ""))
    const [issuerFromLabel, account] = label.includes(":") ? label.split(":", 2) : [null, label]
    return {
      secret: url.searchParams.get("secret") ?? "",
      issuer: url.searchParams.get("issuer") ?? issuerFromLabel ?? null,
      account: account ?? null,
    }
  } catch {
    return { secret: "", issuer: null, account: null }
  }
}

export function groupSecret(secret: string): string {
  return secret.replace(/(.{4})/g, "$1 ").trim()
}
