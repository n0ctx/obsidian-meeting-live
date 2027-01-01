// What belongs to this computer and not to the vault, which may be synced to others: kept in Obsidian's local storage, never in data.json.
import type { App } from "obsidian"

const MACHINE = "meeting-live-machine"
const MICROPHONE = "meeting-live-microphone"

type LocalStore = Pick<App, "loadLocalStorage" | "saveLocalStorage">

/** A name for this computer that says nothing about it; made up the first time it is asked for. */
export function machineId(store: LocalStore): string {
  const known: unknown = store.loadLocalStorage(MACHINE)
  if (typeof known === "string" && known) return known
  const id = Math.random().toString(36).slice(2, 12)
  store.saveLocalStorage(MACHINE, id)
  return id
}

/**
 * The microphone chosen on this computer; "" is the system's default. Ids of input devices mean nothing on another computer, so the
 * one in data.json, where versions before 1.3.1 kept it, counts until a choice is made here, and only if this computer has it.
 */
export async function chosenMicrophone(store: LocalStore, shared: string, present: () => Promise<readonly string[]>): Promise<string> {
  const own: unknown = store.loadLocalStorage(MICROPHONE)
  if (typeof own === "string") return own
  return shared && (await present().catch((): string[] => [])).includes(shared) ? shared : ""
}

export function chooseMicrophone(store: LocalStore, deviceId: string): void {
  store.saveLocalStorage(MICROPHONE, deviceId)
}
