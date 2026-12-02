/**
 * ASR utility process. Owns the speech models, the capture source, and one pipeline per channel: Silero VAD
 * cuts the channel into utterances and Parakeet transcribes each one (`parakeet.ts`). On the system channel,
 * Moonshine's diarizer runs alongside on the same audio; each utterance becomes one line per sentence, and
 * each sentence gets the remote speaker who was talking then. Audio never passes through the main process.
 */
import fs from 'node:fs'
import path from 'node:path'
import { type Sentence, SpeakerTimeline, splitSentences } from '@shared/asr'
import type { AsrEvents, AsrRequests, AudioSourceSpec } from '@shared/protocol'
import type { Channel } from '@shared/types'
import { type DownloadFile, downloadFiles, isComplete } from '../download'
import { emit, installCrashReporting, serve } from '../rpc'
import {
  FLAG_FORCE_UPDATE,
  MoonshineLibrary,
  type MoonshineManifest,
  type MoonshineStream,
  type MoonshineTranscriber,
} from './moonshine'
import { SAMPLE_RATE, SpeechRecognizer, speechModelFiles, speechModelPaths, UtteranceDetector } from './parakeet'
import { type AudioSource, openSource } from './sources'

const send = <K extends keyof AsrEvents & string>(type: K, payload: AsrEvents[K]) => emit<AsrEvents, K>(type, payload)
installCrashReporting((message) => send('error', { message }))

const PASS_INTERVAL_MS = 750
/**
 * Coarser diarization cadence: ~0.55 extra cores instead of ~1.2 (measured on an M5 Pro).
 *
 * The window is how much recent audio each re-clustering looks at. The library's default, 120 s, carries
 * speaker labels forward only by time overlap between consecutive windows: anyone quiet for two minutes came
 * back as a new speaker, and a label could drift from one person to the next (23 "speakers" in a recorded
 * four-person meeting). An hour keeps everyone apart at no measurable cost per pass. No limit at all (0) is
 * not an option: clustering grows with the square of the audio, and stalls for seconds by the third hour.
 */
const DIARIZATION_OPTIONS = {
  diarization_analyze_cadence: '3',
  diarization_cluster_cadence: '10',
  diarization_cluster_window_sec: '3600',
}

let lib: MoonshineLibrary | null = null
let modelsRoot = ''

function library(): MoonshineLibrary {
  if (!lib) throw new Error('ASR worker not initialized')
  return lib
}

function manifestFiles(manifest: MoonshineManifest): { dir: string; files: DownloadFile[] } {
  const group = manifest.groups[0]
  if (!group) throw new Error('empty model manifest')
  const dir = path.join(modelsRoot, 'moonshine', new URL(group.base_url).pathname)
  return {
    dir,
    files: group.files.map((f) => ({
      url: f.url ?? `${group.base_url.replace(/\/$/, '')}/${f.name}`,
      dest: path.join(dir, f.name),
      size: f.size ?? null,
    })),
  }
}

const diarizationModel = () => manifestFiles(library().diarizationDependencies())

/** Moonshine's speech models (from before Parakeet) take ~300 MB; only its diarization model is still used. */
function removeMoonshineSpeechModels() {
  const root = path.join(modelsRoot, 'moonshine', 'model')
  if (!fs.existsSync(root)) return
  for (const name of fs.readdirSync(root)) {
    if (/^(tiny|base|small|medium)(-streaming)?-en$/.test(name))
      fs.rmSync(path.join(root, name), { recursive: true, force: true })
  }
}

/** Moonshine with transcription switched off: a running timeline of who spoke when on one channel. */
class Diarizer {
  private readonly transcriber: MoonshineTranscriber
  private readonly stream: MoonshineStream
  private readonly timeline = new SpeakerTimeline()

  constructor(modelDir: string) {
    this.transcriber = library().loadTranscriber('', 0, {
      skip_transcription: 'true',
      return_audio_data: 'false',
      identify_speakers: 'true',
      diarization_model_dir: modelDir,
      ...DIARIZATION_OPTIONS,
    })
    this.stream = this.transcriber.createStream()
  }

  addAudio(samples: Float32Array) {
    this.stream.addAudio(samples, SAMPLE_RATE)
  }

  /** Runs a diarization pass. Returns whether the timeline changed, anywhere in the meeting. */
  update(flags = 0): boolean {
    const { lines } = this.stream.transcribe(0, flags)
    return this.timeline.replace(
      lines.map((line) => ({
        start: line.startTime,
        end: line.startTime + line.duration,
        spans: line.speakerSpans(),
      })),
    )
  }

  speakerFor(startSec: number, endSec: number): number | null {
    return this.timeline.speakerFor(startSec, endSec)
  }

  stop() {
    this.stream.stop()
  }

  free() {
    this.stream.free()
    this.transcriber.free()
  }
}

interface EmittedLine {
  lineId: string
  startSec: number
  endSec: number
  speakerIndex: number | null
}

/** Turns one channel's audio into `line` events (and, with a diarizer, `speaker` updates). */
class ChannelPipeline {
  private pending: Float32Array[] = []
  private lineCount = 0
  /** Every system-channel line so far: re-clustering can move any line of the last hour to another speaker. */
  private readonly emitted: EmittedLine[] = []
  private active = false
  private running = true
  private loop: Promise<void>

  constructor(
    readonly channel: Channel,
    private readonly recognizer: SpeechRecognizer,
    private readonly detector: UtteranceDetector,
    private readonly diarizer: Diarizer | null,
  ) {
    this.loop = this.run()
  }

  push(samples: Float32Array) {
    this.pending.push(samples)
  }

  /** One pass every PASS_INTERVAL_MS, scheduled with timers so capture I/O is drained between passes. */
  private async run() {
    while (this.running) {
      await new Promise((r) => setTimeout(r, PASS_INTERVAL_MS))
      if (!this.running) break
      try {
        this.pass(0)
      } catch (error) {
        send('error', { message: `${this.channel} transcription: ${error instanceof Error ? error.message : error}` })
      }
    }
  }

  private flushAudio() {
    if (!this.pending.length) return
    const total = this.pending.reduce((n, a) => n + a.length, 0)
    const merged = new Float32Array(total)
    let offset = 0
    for (const a of this.pending) {
      merged.set(a, offset)
      offset += a.length
    }
    this.pending = []
    this.detector.push(merged)
    this.diarizer?.addAudio(merged)
  }

  private pass(diarizerFlags: number) {
    this.flushAudio()
    const speakersChanged = this.diarizer?.update(diarizerFlags) ?? false

    if (speakersChanged) {
      // Lines that arrived before the diarizer had an answer, and ones a re-clustering moved.
      for (const line of this.emitted) {
        const speakerIndex = this.diarizer?.speakerFor(line.startSec, line.endSec) ?? null
        if (speakerIndex === null || speakerIndex === line.speakerIndex) continue
        line.speakerIndex = speakerIndex
        send('speaker', { lineId: line.lineId, speakerIndex })
      }
    }

    for (const utterance of this.detector.take()) {
      const startSec = utterance.start / SAMPLE_RATE
      const endSec = startSec + utterance.samples.length / SAMPLE_RATE
      for (const sentence of this.sentences(utterance.samples, endSec - startSec)) {
        this.emitLine(sentence.text, startSec + sentence.start, startSec + sentence.end)
      }
    }

    const speaking = this.detector.speaking
    if (speaking !== this.active) {
      this.active = speaking
      send('activity', { channel: this.channel, active: speaking })
    }
  }

  /**
   * The lines one utterance becomes. With a diarizer that is one per sentence, since a single utterance often
   * holds two people; the mic is one person, so it stays whole.
   */
  private sentences(samples: Float32Array, durationSec: number): Sentence[] {
    const { text, tokens } = this.recognizer.transcribe(samples)
    if (!text) return []
    const whole = [{ text, start: 0, end: durationSec }]
    if (!this.diarizer) return whole
    const sentences = splitSentences(tokens)
    if (sentences.length < 2) return whole
    // Token times mark where each sentence's words are; stretch the ends so the pieces tile the utterance.
    sentences[0].start = 0
    sentences[sentences.length - 1].end = durationSec
    return sentences
  }

  private emitLine(text: string, startSec: number, endSec: number) {
    const lineId = `${this.channel}:${this.lineCount++}`
    const speakerIndex = this.diarizer?.speakerFor(startSec, endSec) ?? null
    if (this.diarizer) this.emitted.push({ lineId, startSec, endSec, speakerIndex })
    send('line', {
      lineId,
      channel: this.channel,
      startMs: Math.round(startSec * 1000),
      endMs: Math.round(endSec * 1000),
      text,
      diarized: !!this.diarizer,
      speakerIndex,
    })
  }

  /** Stops the loop, transcribes whatever is buffered, and releases native resources. */
  async finish() {
    this.running = false
    await this.loop
    try {
      this.flushAudio()
      this.detector.flush()
      this.diarizer?.stop()
      this.pass(FLAG_FORCE_UPDATE)
    } catch (error) {
      send('error', { message: `${this.channel} final pass: ${error instanceof Error ? error.message : error}` })
    }
    if (this.active) send('activity', { channel: this.channel, active: false })
    this.diarizer?.free()
  }
}

interface Session {
  source: AudioSource
  pipelines: Map<Channel, ChannelPipeline>
}

let session: Session | null = null

async function startSession(separateSpeakers: boolean, spec: AudioSourceSpec) {
  if (session) throw new Error('already recording')
  if (!speechModelFiles(modelsRoot).every(isComplete)) throw new Error('The speech model is not downloaded yet')
  const paths = speechModelPaths(modelsRoot)
  // Loads in under a second. Not kept between calls: it holds ~700 MB, released when the session is.
  const recognizer = new SpeechRecognizer(paths)

  const channels: Channel[] =
    spec.kind === 'files' ? (['mic', 'system'] as const).filter((c) => !!spec[c]) : ['mic', 'system']
  const pipelines = new Map<Channel, ChannelPipeline>()
  for (const channel of channels) {
    let diarizer: Diarizer | null = null
    if (channel === 'system' && separateSpeakers) {
      const dia = diarizationModel()
      if (dia.files.every(isComplete)) diarizer = new Diarizer(dia.dir)
      else send('error', { message: 'Speaker separation model missing; labelling remote audio as "Them".' })
    }
    pipelines.set(channel, new ChannelPipeline(channel, recognizer, new UtteranceDetector(paths.vad), diarizer))
  }

  const source = openSource(spec, {
    onAudio: (channel, samples) => pipelines.get(channel)?.push(samples),
    onEvent: (event) => send('capture', event),
    onEnded: (reason) => send('source-ended', { reason }),
  })
  session = { source, pipelines }
}

async function stopSession() {
  const current = session
  session = null
  if (!current) return
  await current.source.stop()
  await Promise.all([...current.pipelines.values()].map((p) => p.finish()))
}

serve<AsrRequests>({
  init({ libDir, modelsDir }) {
    lib = new MoonshineLibrary(libDir)
    modelsRoot = modelsDir
    removeMoonshineSpeechModels()
    return { version: lib.version() }
  },
  'model-status'() {
    return {
      installed: speechModelFiles(modelsRoot).every(isComplete),
      diarizationInstalled: diarizationModel().files.every(isComplete),
    }
  },
  async download({ diarization }) {
    const files = [...speechModelFiles(modelsRoot), ...(diarization ? diarizationModel().files : [])]
    await downloadFiles(files, (p) => send('download-progress', p))
  },
  start({ separateSpeakers, source }) {
    return startSession(separateSpeakers, source)
  },
  stop() {
    return stopSession()
  },
})
