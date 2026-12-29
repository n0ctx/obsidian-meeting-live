import type { MarkdownPostProcessorContext } from "obsidian"
import { isCardHeading, summaryRegions, type RegionSpan } from "../meeting/noteSummary.ts"

// The AI summary in a note is plain Markdown between two comment markers. Both views dress it as a panel in the card's own
// look with classes only (the "Summary panel" section of styles.css): a section or line inside a region gets `ml-sum`,
// plus a word for where it sits. Nothing is wrapped around the Markdown, so block ids keep resolving to their own line.

/**
 * Classes of the line `n` (0-based) of a region: the markers, the blank lines next to them and lines with only a block id fold away; the first and last
 * text line close the panel's top and bottom.
 */
export function panelClasses(span: RegionSpan, n: number, blank: boolean, idLine = false): string[] {
  if (n === span.start || n === span.end || idLine || (blank && (n < span.first || n > span.last))) return ["ml-sum-marker"]
  const classes = ["ml-sum"]
  if (n === span.first) classes.push("ml-sum-first")
  if (n === span.last) classes.push("ml-sum-last")
  if (blank) classes.push("ml-sum-gap")
  return classes
}

/** A line that only gives the block above it an id, as folded points have one. */
export const ID_LINE = /^\^m-\d{8}-[a-z0-9]+-[st]\d+[ \t]*$/

let cached: { text: string; spans: RegionSpan[] } | undefined

/** The regions of a note's text; reading view asks once per rendered section, so the last answer is kept. */
function regionsIn(text: string): RegionSpan[] {
  if (cached?.text !== text) cached = { text, spans: text.includes("meeting-live-summary") ? summaryRegions(text.split("\n")) : [] }
  return cached.spans
}

/** Reading view: marks the section `el` when it lies inside a summary region, or is the heading the plugin wrote above a block. Embeds and previews give no section info and stay as they are. */
export function markSummarySection(el: HTMLElement, ctx: MarkdownPostProcessorContext): void {
  const info = ctx.getSectionInfo(el)
  if (!info) return
  if (info.lineStart === info.lineEnd && el.firstElementChild?.tagName === "H3") {
    const lines = info.text.split("\n")
    if (isCardHeading(lines[info.lineStart], lines[info.lineStart + 1])) {
      el.addClass("ml-card-heading")
      return
    }
  }
  const span = regionsIn(info.text).find((s) => info.lineStart >= s.start && info.lineEnd <= s.end)
  if (!span) return
  const idOnly = info.lineStart === info.lineEnd && ID_LINE.test(info.text.split("\n", info.lineStart + 1)[info.lineStart])
  if (info.lineEnd <= span.start || info.lineStart >= span.end || idOnly) {
    el.addClass("ml-sum-marker")
    return
  }
  el.addClass("ml-sum")
  if (info.lineStart <= span.first && info.lineEnd >= span.first) el.addClass("ml-sum-first")
  if (info.lineStart <= span.last && info.lineEnd >= span.last) el.addClass("ml-sum-last")
}
