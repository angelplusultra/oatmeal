import { describe, expect, it } from 'vitest'
import { cleanAsrText, heldUp, majoritySpeaker, SpeakerTimeline, splitSentences, type TimedToken } from './asr'

describe('cleanAsrText', () => {
  it('restores the space before a currency amount', () => {
    expect(cleanAsrText('raise the tier from$40 to$50 per seat')).toBe('raise the tier from $40 to $50 per seat')
    expect(cleanAsrText('about€20')).toBe('about €20')
  })

  it('leaves amounts that are already spaced or start the line alone', () => {
    expect(cleanAsrText('$40 is fine, not $50')).toBe('$40 is fine, not $50')
  })

  it('collapses whitespace', () => {
    expect(cleanAsrText('  so  we\tshipped it ')).toBe('so we shipped it')
  })
})

describe('majoritySpeaker', () => {
  const spans = [
    { start: 0, end: 4, speaker: 0 },
    { start: 4, end: 5, speaker: 1 },
    { start: 6, end: 10, speaker: 1 },
  ]

  it('picks the speaker with the most overlap', () => {
    expect(majoritySpeaker(spans, 3, 7)).toBe(1)
    expect(majoritySpeaker(spans, 0, 4.5)).toBe(0)
  })

  it('sums overlap across a speaker’s spans', () => {
    // Speaker 0's single span overlaps most (1.5 s), but speaker 1's two pieces add up to more (2 s).
    const split = [
      { start: 0, end: 2.5, speaker: 0 },
      { start: 2.5, end: 3.5, speaker: 1 },
      { start: 4, end: 6, speaker: 1 },
    ]
    expect(majoritySpeaker(split, 1, 5)).toBe(1)
  })

  it('returns null without overlap', () => {
    expect(majoritySpeaker(spans, 5, 6)).toBeNull()
    expect(majoritySpeaker([], 0, 1)).toBeNull()
  })
})

describe('heldUp', () => {
  it('keeps a line most retakes agree with, whatever the punctuation', () => {
    expect(heldUp('Yeah.', ['Yeah', 'yeah.', ''])).toBe(true)
    expect(heldUp('I still want a cat.', ['I still want a car.', 'Still want a cat', 'Okay.'])).toBe(true)
  })

  it('drops a line the retakes do not back up', () => {
    expect(heldUp('Yeah.', ['', '', 'Yeah.'])).toBe(false)
    expect(heldUp('Okay.', ['Uh', 'We can', ''])).toBe(false)
  })
})

describe('SpeakerTimeline', () => {
  const lines = () => [
    { start: 0, end: 5, spans: [{ start: 0, end: 5, speaker: 0 }] },
    {
      start: 6,
      end: 12,
      spans: [
        { start: 6, end: 9, speaker: 1 },
        { start: 9, end: 12, speaker: 0 },
      ],
    },
    { start: 20, end: 24, spans: [{ start: 20, end: 24, speaker: 1 }] },
    { start: 300, end: 304, spans: [{ start: 300, end: 304, speaker: 2 }] },
  ]

  it('finds the speaker for a time range, across lines', () => {
    const timeline = new SpeakerTimeline()
    timeline.replace(lines())
    expect(timeline.speakerFor(1, 4)).toBe(0)
    expect(timeline.speakerFor(6.5, 8)).toBe(1)
    expect(timeline.speakerFor(4, 8.5)).toBe(1)
    expect(timeline.speakerFor(301, 303)).toBe(2)
    expect(timeline.speakerFor(100, 200)).toBeNull()
    expect(new SpeakerTimeline().speakerFor(0, 1)).toBeNull()
  })

  it('reports a change anywhere in the meeting, and none when nothing moved', () => {
    const timeline = new SpeakerTimeline()
    expect(timeline.replace(lines())).toBe(true)
    expect(timeline.replace(lines())).toBe(false)
    // A re-clustering gives the first line, minutes old, to another speaker.
    const relabelled = lines()
    relabelled[0].spans[0].speaker = 2
    expect(timeline.replace(relabelled)).toBe(true)
    expect(timeline.speakerFor(1, 4)).toBe(2)
    expect(timeline.replace([...lines(), { start: 310, end: 311, spans: [] }])).toBe(true)
  })
})

describe('SpeakerTimeline with a leftover speaker', () => {
  // Speaker 9 only ever gets fragments inside lines that speakers 0 and 1 hold.
  const timeline = new SpeakerTimeline()
  timeline.replace([
    { start: 0, end: 8, spans: [{ start: 0, end: 8, speaker: 0 }] },
    { start: 9, end: 15, spans: [{ start: 9, end: 15, speaker: 1 }] },
    {
      start: 20,
      end: 26,
      spans: [
        { start: 20, end: 22.5, speaker: 9 },
        { start: 22.5, end: 26, speaker: 0 },
      ],
    },
    { start: 30, end: 31, spans: [{ start: 30, end: 31, speaker: 5 }] },
  ])

  it('gives a sentence only the leftover speaker covers to whoever holds the line', () => {
    expect(timeline.speakerFor(20, 22.4)).toBe(0)
  })

  it('still tells established speakers apart inside one line', () => {
    const two = new SpeakerTimeline()
    two.replace([
      { start: 0, end: 8, spans: [{ start: 0, end: 8, speaker: 0 }] },
      { start: 9, end: 15, spans: [{ start: 9, end: 15, speaker: 1 }] },
      {
        start: 20,
        end: 26,
        spans: [
          { start: 20, end: 22.5, speaker: 1 },
          { start: 22.5, end: 26, speaker: 0 },
        ],
      },
    ])
    expect(two.speakerFor(20, 22.4)).toBe(1)
    expect(two.speakerFor(22.6, 26)).toBe(0)
  })

  it('keeps someone new who has a line to themselves', () => {
    expect(timeline.speakerFor(30, 31)).toBe(5)
  })
})

describe('splitSentences', () => {
  /** Tokens 0.25 s apart, as the recognizer returns them: a leading space starts a word. */
  const tokens = (...texts: string[]): TimedToken[] =>
    texts.map((text, i) => ({ text, start: i * 0.25, end: i * 0.25 + 0.2 }))

  it('cuts at sentence ends and keeps each sentence’s time', () => {
    const out = splitSentences(tokens(' Does', ' that', ' work', '?', ' Yeah', ',', ' that', ' work', 's', '.'))
    expect(out.map((s) => s.text)).toEqual(['Does that work?', 'Yeah, that works.'])
    expect(out[0]).toMatchObject({ start: 0, end: 0.95 })
    expect(out[1]).toMatchObject({ start: 1, end: 2.45 })
  })

  it('does not cut inside numbers or before a lowercase word', () => {
    const out = splitSentences(
      tokens(' It', ' is', ' 3', '.', '5', ' percent', ',', ' e', '.', 'g', '.', ' today', '.'),
    )
    expect(out.map((s) => s.text)).toEqual(['It is 3.5 percent, e.g. today.'])
  })

  it('keeps unpunctuated speech whole and tidies the text', () => {
    expect(splitSentences(tokens(' from', '$', '40', ' to', ' fifty')).map((s) => s.text)).toEqual([
      'from $40 to fifty',
    ])
    expect(splitSentences([])).toEqual([])
  })
})
