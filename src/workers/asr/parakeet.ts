/**
 * Speech-to-text with NVIDIA Parakeet TDT 0.6B v2 (int8) and Silero VAD, both through sherpa-onnx's Node addon.
 * Parakeet is not a streaming model: Silero cuts each channel into utterances and each one is decoded whole,
 * which is also when the UI shows a line. Benchmarked against Moonshine Medium on accented, conversational
 * English (EdAcc), it made about 30% fewer errors and half as many misheard words.
 *
 * Decoding stays greedy. sherpa's hotword biasing needs beam search, which was less accurate here on its own,
 * and at strengths that fixed missed words it also wrote the hotwords into noise and unrelated speech.
 */
import os from 'node:os'
import path from 'node:path'
import { cleanAsrText, heldUp, type TimedToken } from '@shared/asr'
import sherpa, { type OfflineRecognizer, type Vad } from 'sherpa-onnx-node'
import type { DownloadFile } from '../download'

export const SAMPLE_RATE = 16000
/** Silero's window at 16 kHz. */
const VAD_WINDOW = 512
/**
 * Utterances shorter than this are decoded three more times, with these seconds of silence before and after,
 * and dropped unless the text holds up (`heldUp`). On coughs, breathing, sips, sneezes and similar sounds
 * (ESC-50) the voice detector and Parakeet produced a line, mostly "Yeah." or "Okay.", for about one clip in
 * four; this check removes 93% of those lines and keeps 93% of real short replies (Speech Commands, EdAcc).
 * Most of what else it drops is short lines Parakeet had misheard.
 */
const SHORT_UTTERANCE_SEC = 2
const RETAKE_SILENCE_SEC = [
  [0.25, 0],
  [0.4, 0.4],
  [1, 1],
]

// Pinned to a revision; the files are checked against these hashes after download.
const PARAKEET_BASE =
  'https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8/resolve/84b478d541cdbf0c296a7ab5f1e20a6f8f998114'
const PARAKEET_FILES = [
  {
    name: 'encoder.int8.onnx',
    size: 652282309,
    sha256: '92a10bd9c23936ea0566c29f963bc57c2a5df4261b6a8921c39abea66557ca8b',
  },
  {
    name: 'decoder.int8.onnx',
    size: 7257753,
    sha256: '4d097bae3bac5c96018d5293ba39f1b657296102b142affda40378f38b020f41',
  },
  {
    name: 'joiner.int8.onnx',
    size: 1739080,
    sha256: '77a29f3e5ac7d37074e0af465391b80f314015d5b97f0f90c6c7767f1d56f428',
  },
  { name: 'tokens.txt', size: 9384, sha256: 'ec182b70dd42113aff6c5372c75cac58c952443eb22322f57bbd7f53977d497d' },
]
const SILERO_VAD = {
  url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx',
  name: 'silero_vad.onnx',
  size: 643854,
  sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6',
}

/** Total download size of everything `speechModelFiles` lists. */
export const SPEECH_MODEL_BYTES = [...PARAKEET_FILES, SILERO_VAD].reduce((n, f) => n + f.size, 0)

export interface SpeechModelPaths {
  dir: string
  vad: string
}

export function speechModelPaths(modelsRoot: string): SpeechModelPaths {
  return {
    dir: path.join(modelsRoot, 'parakeet-tdt-0.6b-v2-int8'),
    vad: path.join(modelsRoot, 'silero-vad', SILERO_VAD.name),
  }
}

export function speechModelFiles(modelsRoot: string): DownloadFile[] {
  const { dir, vad } = speechModelPaths(modelsRoot)
  return [
    ...PARAKEET_FILES.map((f) => ({ url: `${PARAKEET_BASE}/${f.name}`, dest: path.join(dir, f.name), ...f })),
    { url: SILERO_VAD.url, dest: vad, size: SILERO_VAD.size, sha256: SILERO_VAD.sha256 },
  ]
}

/** One recognizer serves both channels: decodes run one at a time on the worker's thread. */
export class SpeechRecognizer {
  private readonly recognizer: OfflineRecognizer

  constructor(paths: SpeechModelPaths) {
    const file = (name: string) => path.join(paths.dir, name)
    this.recognizer = new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: file('encoder.int8.onnx'),
          decoder: file('decoder.int8.onnx'),
          joiner: file('joiner.int8.onnx'),
        },
        tokens: file('tokens.txt'),
        // ~30× faster than real time on 4 Apple Silicon cores. Leave a couple of cores for the call itself.
        numThreads: Math.max(1, Math.min(4, os.availableParallelism() - 2)),
        provider: 'cpu',
        modelType: 'nemo_transducer',
      },
    })
  }

  /** The text of one utterance, or empty text when there was no speech in it. */
  transcribe(samples: Float32Array): Transcription {
    const heard = this.decode(samples)
    if (!heard.text || samples.length >= SHORT_UTTERANCE_SEC * SAMPLE_RATE) return heard
    const retakes = RETAKE_SILENCE_SEC.map(([before, after]) => {
      const padded = new Float32Array(samples.length + Math.round((before + after) * SAMPLE_RATE))
      padded.set(samples, Math.round(before * SAMPLE_RATE))
      return this.decode(padded).text
    })
    return heldUp(heard.text, retakes) ? heard : { text: '', tokens: [] }
  }

  private decode(samples: Float32Array): Transcription {
    const stream = this.recognizer.createStream()
    stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples })
    this.recognizer.decode(stream)
    const result = this.recognizer.getResult(stream)
    const starts = result.timestamps ?? []
    const tokens = (result.tokens ?? []).map((text, i) => {
      const start = starts[i] ?? 0
      return { text, start, end: start + (result.durations?.[i] ?? 0) }
    })
    return { text: cleanAsrText(result.text), tokens }
  }
}

/** What the recognizer heard in one utterance. */
export interface Transcription {
  text: string
  /** The text's tokens with their times within the utterance, for cutting it into sentences. */
  tokens: TimedToken[]
}

/** A finished utterance: where it starts in the channel's stream, and its audio. */
export interface Utterance {
  start: number
  samples: Float32Array
}

/** Cuts one channel into utterances with Silero VAD. Settings are the ones the benchmark above used. */
export class UtteranceDetector {
  private readonly vad: Vad
  private carry = new Float32Array(0)

  constructor(modelPath: string) {
    this.vad = new sherpa.Vad(
      {
        sileroVad: {
          model: modelPath,
          threshold: 0.45,
          minSpeechDuration: 0.25,
          minSilenceDuration: 0.5,
          maxSpeechDuration: 25,
          windowSize: VAD_WINDOW,
        },
        sampleRate: SAMPLE_RATE,
        numThreads: 1,
      },
      60,
    )
  }

  /** Whether someone is talking right now. */
  get speaking(): boolean {
    return this.vad.isDetected()
  }

  /** Feeds audio in whole VAD windows; a partial window waits for the next call. */
  push(samples: Float32Array): void {
    let input = samples
    if (this.carry.length) {
      input = new Float32Array(this.carry.length + samples.length)
      input.set(this.carry)
      input.set(samples, this.carry.length)
    }
    let i = 0
    for (; i + VAD_WINDOW <= input.length; i += VAD_WINDOW) this.vad.acceptWaveform(input.subarray(i, i + VAD_WINDOW))
    this.carry = input.slice(i)
  }

  /** Ends the current utterance, if any, so `take` returns it. */
  flush(): void {
    if (this.carry.length) {
      const last = new Float32Array(VAD_WINDOW)
      last.set(this.carry)
      this.vad.acceptWaveform(last)
      this.carry = new Float32Array(0)
    }
    this.vad.flush()
  }

  /** Utterances completed since the last call, oldest first. */
  take(): Utterance[] {
    const out: Utterance[] = []
    while (!this.vad.isEmpty()) {
      const { start, samples } = this.vad.front(false)
      out.push({ start, samples })
      this.vad.pop()
    }
    return out
  }
}
