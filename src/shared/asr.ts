/** Pure helpers for the speech-to-text worker, kept here so they can be unit-tested without native code. */

import { wordSimilarity } from './echo'

/** A stretch of the diarizer's timeline attributed to one remote speaker (seconds from the start of the stream). */
export interface SpeakerSpan {
  start: number
  end: number
  speaker: number
}

/**
 * Tidies recognizer output. Parakeet's detokenizer drops the space before a currency sign ("from$40"), and
 * leaves stray whitespace around some tokens.
 */
export function cleanAsrText(text: string): string {
  return text
    .replace(/([\p{L}\p{N}])([$€£¥])(?=\d)/gu, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * The speaker who covers most of [start, end), or null when no span overlaps it. Recognizer segments and
 * diarizer lines are cut by different voice detectors, so a segment is matched by how much of it each
 * speaker's spans overlap rather than by any one line.
 */
export function majoritySpeaker(spans: readonly SpeakerSpan[], start: number, end: number): number | null {
  const totals = new Map<number, number>()
  for (const s of spans) {
    const overlap = Math.min(end, s.end) - Math.max(start, s.start)
    if (overlap > 0) totals.set(s.speaker, (totals.get(s.speaker) ?? 0) + overlap)
  }
  let best: number | null = null
  let bestOverlap = 0
  for (const [speaker, overlap] of totals) {
    if (overlap > bestOverlap) {
      best = speaker
      bestOverlap = overlap
    }
  }
  return best
}

/**
 * Whether a short utterance's text held up when the same audio was decoded again (`retakes`, each with a
 * different amount of silence around it). The voice detector lets through coughs, breaths, sips and bumps, and
 * the recognizer turns those into "Yeah.", "Okay." or "Mm-hmm."; that guess rarely survives a change of
 * framing, while a word that was really said does. Two of three retakes must roughly agree.
 */
export function heldUp(text: string, retakes: readonly string[]): boolean {
  return retakes.filter((retake) => wordSimilarity(text, retake) >= 0.5).length >= 2
}

/** One of the diarizer's lines: a stretch of speech and who spoke when inside it. */
export interface DiarizedLine {
  start: number
  end: number
  spans: SpeakerSpan[]
}

function sameLine(a: DiarizedLine, b: DiarizedLine): boolean {
  if (a.start !== b.start || a.end !== b.end || a.spans.length !== b.spans.length) return false
  return a.spans.every((s, i) => {
    const o = b.spans[i]
    return s.start === o.start && s.end === o.end && s.speaker === o.speaker
  })
}

/** A speaker must hold lines adding up to this long before the timeline trusts it on its own. */
const ESTABLISHED_SEC = 3

/**
 * Speakers who clearly hold at least `ESTABLISHED_SEC` of whole lines. Besides the real voices, the
 * diarizer's clustering leaves a leftover speaker or two made of fragments at the edges of other people's
 * turns; such a speaker never holds a line of its own, while a person who says even one thing does.
 */
function establishedSpeakers(lines: readonly DiarizedLine[]): Set<number> {
  const held = new Map<number, number>()
  for (const line of lines) {
    const totals = new Map<number, number>()
    let all = 0
    for (const s of line.spans) {
      totals.set(s.speaker, (totals.get(s.speaker) ?? 0) + s.end - s.start)
      all += s.end - s.start
    }
    for (const [speaker, time] of totals) {
      if (time >= all * 0.6) held.set(speaker, (held.get(speaker) ?? 0) + line.end - line.start)
    }
  }
  return new Set([...held].filter(([, time]) => time >= ESTABLISHED_SEC).map(([speaker]) => speaker))
}

/**
 * The diarizer's current answer for the whole meeting. It keeps re-clustering the last hour, so most of it
 * can change; `replace` says whether anything did, and `speakerFor` finds a time range without scanning
 * every span (an hour-long meeting has thousands).
 */
export class SpeakerTimeline {
  private lines: DiarizedLine[] = []
  private established = new Set<number>()

  /** Takes the diarizer's lines, in time order. Returns whether anything differs from the last call. */
  replace(lines: DiarizedLine[]): boolean {
    const changed = lines.length !== this.lines.length || lines.some((line, i) => !sameLine(line, this.lines[i]))
    this.lines = lines
    if (changed) this.established = establishedSpeakers(lines)
    return changed
  }

  /**
   * Who spoke most of [start, end), among established speakers. When only a leftover speaker covers it, the
   * answer is whoever holds the surrounding line; when nobody there is established yet (the start of a
   * meeting, or someone's first words), it is whoever the diarizer says.
   */
  speakerFor(start: number, end: number): number | null {
    // First line that ends after `start`; lines are in time order and don't overlap.
    let lo = 0
    let hi = this.lines.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (this.lines[mid].end <= start) lo = mid + 1
      else hi = mid
    }
    const spans: SpeakerSpan[] = []
    let from = start
    let to = end
    for (let i = lo; i < this.lines.length && this.lines[i].start < end; i++) {
      spans.push(...this.lines[i].spans)
      from = Math.min(from, this.lines[i].start)
      to = Math.max(to, this.lines[i].end)
    }
    const trusted = spans.filter((s) => this.established.has(s.speaker))
    return (
      majoritySpeaker(trusted, start, end) ?? majoritySpeaker(trusted, from, to) ?? majoritySpeaker(spans, start, end)
    )
  }
}

/** A recognizer token with its time within the utterance, in seconds. Text keeps its leading space. */
export interface TimedToken {
  text: string
  start: number
  end: number
}

/** A sentence cut from an utterance: its text and time within the utterance, in seconds. */
export interface Sentence {
  text: string
  start: number
  end: number
}

/**
 * Cuts an utterance into sentences. The voice detector only cuts at pauses, so one utterance often holds two
 * people ("…does that work? Yeah, that works."); each sentence is matched to a speaker on its own. A sentence
 * ends at ". ? !" when the next token starts a new capitalized word, which leaves "3.5" and "e.g. this" whole.
 * Splitting too often costs nothing: consecutive lines from one speaker are shown and summarized together.
 */
export function splitSentences(tokens: readonly TimedToken[]): Sentence[] {
  const sentences: Sentence[] = []
  let from = 0
  for (let i = 0; i < tokens.length; i++) {
    const next = tokens[i + 1]
    const endsSentence = /[.?!]["')\]]*$/.test(tokens[i].text) && (!next || /^\s+["'([]*[\p{Lu}\p{N}]/u.test(next.text))
    if (!endsSentence && next) continue
    const text = cleanAsrText(
      tokens
        .slice(from, i + 1)
        .map((t) => t.text)
        .join(''),
    )
    if (text) sentences.push({ text, start: tokens[from].start, end: tokens[i].end })
    from = i + 1
  }
  return sentences
}
