import { t } from "../i18n/index.ts"
import type { MeetingSession } from "../meeting/session.ts"
import { voiceColor, voiceLabel } from "../meeting/speakerNames.ts"
import type { Utterance } from "../meeting/types.ts"

/** A small coloured label saying who speaks: the name the voice was given, else its number. The colour stays the voice's own. */
export function speakerChip(parent: HTMLElement, session: MeetingSession, u: Pick<Utterance, "speaker" | "startMs">, clickable = true): HTMLElement {
  const id = u.speaker ?? ""
  const name = session.speakerNameOf(u)
  return parent.createSpan({
    cls: `ml-spk ml-spk-${voiceColor(session.meta, id, name)}${clickable ? " is-link" : ""}`,
    text: voiceLabel(session.noteLang, id, name),
    attr: { "data-speaker": id, ...(clickable ? { title: t("speaker.rename") } : {}) },
  })
}
