import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { HttpError, type ReportStorage } from "./platform"

export function privateReports(directory: string, key: Buffer, scan: (bytes: Uint8Array) => Promise<void>): ReportStorage {
  function path(id: string) {
    if (!/^[\da-f]{32}$/.test(id)) throw new HttpError(404, "not_found", "The document is unavailable.")
    return join(directory, id)
  }

  return {
    async put(bytes) {
      if (bytes.byteLength === 0 || bytes.byteLength > 10 * 1024 * 1024) {
        throw new HttpError(413, "file_size", "Files must be between 1 byte and 10 MB.")
      }
      await scan(bytes)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const id = randomBytes(16).toString("hex")
      const iv = randomBytes(12)
      const cipher = createCipheriv("aes-256-gcm", key, iv)
      cipher.setAAD(Buffer.from(id))
      const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()])
      await writeFile(path(id), Buffer.concat([iv, cipher.getAuthTag(), encrypted]), { flag: "wx", mode: 0o600 })
      return id
    },
    async get(id) {
      try {
        const ciphertext = await readFile(path(id))
        const decipher = createDecipheriv("aes-256-gcm", key, ciphertext.subarray(0, 12))
        decipher.setAAD(Buffer.from(id))
        decipher.setAuthTag(ciphertext.subarray(12, 28))
        return new Uint8Array(Buffer.concat([decipher.update(ciphertext.subarray(28)), decipher.final()]))
      } catch {
        throw new HttpError(404, "not_found", "The document is unavailable.")
      }
    },
    async remove(id) {
      await unlink(path(id)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
      })
    },
  }
}

export function reportScanner(command?: string, synthetic = false) {
  return async (bytes: Uint8Array) => {
    if (command) {
      let status: number
      try {
        const scan = Bun.spawn([command, "--no-summary", "-"], {
          stdin: new Blob([new Uint8Array(bytes)]),
          stdout: "ignore",
          stderr: "ignore",
          timeout: 20_000,
        })
        status = await scan.exited
      } catch {
        throw new HttpError(503, "scan_unavailable", "The file check is unavailable. Try again later.")
      }
      if (status === 0) return
      if (status !== 1) throw new HttpError(503, "scan_unavailable", "The file check is unavailable. Try again later.")
    } else if (!synthetic) {
      throw new HttpError(503, "scan_unavailable", "The file check is unavailable. Try again later.")
    } else if (!Buffer.from(bytes).includes("PRACTICERELAY_SYNTHETIC_SCAN_REJECTION")) {
      return
    }

    throw new HttpError(422, "file_rejected", "The file did not pass the upload check.")
  }
}
