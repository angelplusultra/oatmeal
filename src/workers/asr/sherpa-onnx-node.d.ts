// The parts of sherpa-onnx-node (https://github.com/k2-fsa/sherpa-onnx) that the ASR worker uses. The package
// ships JSDoc only, no type declarations. It's CommonJS, so import it as a default (`import sherpa from …`):
// Node's ESM loader can't see its named exports.
declare module 'sherpa-onnx-node' {
  export interface OfflineRecognizerConfig {
    featConfig: { sampleRate: number; featureDim: number }
    modelConfig: {
      transducer: { encoder: string; decoder: string; joiner: string }
      tokens: string
      numThreads: number
      provider: 'cpu'
      modelType: 'nemo_transducer'
      debug?: number
    }
    decodingMethod?: 'greedy_search'
  }

  export interface OfflineStream {
    acceptWaveform(wave: { sampleRate: number; samples: Float32Array }): void
  }

  /** `timestamps` and `durations` have one entry per token, in seconds into the audio. */
  export interface OfflineRecognizerResult {
    text: string
    tokens?: string[]
    timestamps?: number[]
    durations?: number[]
  }

  export class OfflineRecognizer {
    constructor(config: OfflineRecognizerConfig)
    createStream(): OfflineStream
    decode(stream: OfflineStream): void
    getResult(stream: OfflineStream): OfflineRecognizerResult
  }

  export interface VadConfig {
    sileroVad: {
      model: string
      threshold: number
      minSpeechDuration: number
      minSilenceDuration: number
      maxSpeechDuration: number
      windowSize: number
    }
    sampleRate: number
    numThreads: number
    debug?: boolean
  }

  export class Vad {
    constructor(config: VadConfig, bufferSizeInSeconds: number)
    acceptWaveform(samples: Float32Array): void
    isEmpty(): boolean
    isDetected(): boolean
    /**
     * The oldest finished segment. Pass `false`: Electron refuses the default, an external buffer pointing
     * into the detector's own memory ("External buffers are not allowed").
     */
    front(enableExternalBuffer: false): { start: number; samples: Float32Array }
    pop(): void
    flush(): void
  }

  const sherpa: { OfflineRecognizer: typeof OfflineRecognizer; Vad: typeof Vad }
  export default sherpa
}
