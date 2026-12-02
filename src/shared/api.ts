/** The API the preload script exposes to the renderer as `window.oatmeal`. */

import type { OmarchyTheme } from './omarchy'
import type {
  Channel,
  Meeting,
  MeetingListItem,
  ModelKind,
  ModelStatus,
  PanelAction,
  PanelState,
  PermissionStatus,
  RecordingState,
  Segment,
  Settings,
  SummaryProgress,
  UpdateState,
} from './types'

export type ExportFormat = 'notes-md' | 'transcript-txt' | 'transcript-md' | 'transcript-json'

export interface OatmealEvents {
  'meetings-changed': null
  'meeting-updated': { meetingId: string }
  /** A new transcript line, or an existing one whose speaker/echo flag changed. */
  segment: { meetingId: string; segment: Segment }
  /** Many of a meeting's lines changed at once (speakers renumbered when it ended): fetch them again. */
  'segments-changed': { meetingId: string }
  activity: { channel: Channel; active: boolean }
  'recording-state': RecordingState
  'summary-progress': SummaryProgress
  'model-status': ModelStatus
  panel: PanelState | null
  navigate: { meetingId: string } | { view: 'settings' }
  toast: { kind: 'info' | 'success' | 'error'; message: string }
  'update-state': UpdateState
  /** The Omarchy desktop theme changed (Linux). */
  'omarchy-theme': OmarchyTheme
}

export interface OatmealInvoke {
  listMeetings(query?: string): Promise<MeetingListItem[]>
  getMeeting(id: string): Promise<Meeting | null>
  getSegments(id: string): Promise<Segment[]>
  renameMeeting(id: string, title: string): Promise<void>
  renameSpeaker(id: string, key: string, name: string): Promise<void>
  deleteMeeting(id: string): Promise<void>
  generateNotes(id: string): Promise<void>
  setActionItemDone(id: string, index: number, done: boolean): Promise<void>
  exportMeeting(id: string, format: ExportFormat): Promise<boolean>
  copyNotes(id: string): Promise<void>
  startRecording(): Promise<void>
  stopRecording(): Promise<void>
  getRecordingState(): Promise<RecordingState>
  getSettings(): Promise<Settings>
  updateSettings(patch: Partial<Settings>): Promise<Settings>
  getModelStatus(): Promise<ModelStatus>
  downloadModel(kind: ModelKind): Promise<void>
  cancelDownload(): Promise<void>
  /** Opens a file picker for a GGUF; resolves to its path, or null if cancelled. */
  chooseModelFile(): Promise<string | null>
  getPermissions(): Promise<PermissionStatus>
  requestPermission(kind: 'microphone' | 'systemAudio'): Promise<PermissionStatus>
  openPermissionSettings(kind: 'microphone' | 'systemAudio'): Promise<void>
  openDataFolder(): Promise<void>
  /** Opens the GitHub repo, or a new bug report / feature request, in the browser. */
  openLink(target: 'repo' | 'bug' | 'feature'): Promise<void>
  /** Whether Oatmeal opens at login, or null where it can't (Linux, and unpackaged dev builds). */
  getOpenAtLogin(): Promise<boolean | null>
  setOpenAtLogin(open: boolean): Promise<boolean | null>
  getPanel(): Promise<PanelState | null>
  respondToPanel(action: PanelAction): Promise<void>
  /** Where the main window should open (set when it was created by a notification or a new recording). */
  takePendingNavigation(): Promise<OatmealEvents['navigate'] | null>
  getUpdateState(): Promise<UpdateState>
  checkForUpdates(): Promise<void>
  /** Quits and relaunches into the downloaded version. Refused while recording. */
  installUpdate(): Promise<void>
  /** The Omarchy desktop theme's colors, or null to use Pantry (not on Omarchy). */
  getOmarchyTheme(): Promise<OmarchyTheme | null>
}

export const INVOKE_METHODS = [
  'listMeetings',
  'getMeeting',
  'getSegments',
  'renameMeeting',
  'renameSpeaker',
  'deleteMeeting',
  'generateNotes',
  'setActionItemDone',
  'exportMeeting',
  'copyNotes',
  'startRecording',
  'stopRecording',
  'getRecordingState',
  'getSettings',
  'updateSettings',
  'getModelStatus',
  'downloadModel',
  'cancelDownload',
  'chooseModelFile',
  'getPermissions',
  'requestPermission',
  'openPermissionSettings',
  'openDataFolder',
  'openLink',
  'getOpenAtLogin',
  'setOpenAtLogin',
  'getPanel',
  'respondToPanel',
  'takePendingNavigation',
  'getUpdateState',
  'checkForUpdates',
  'installUpdate',
  'getOmarchyTheme',
] as const satisfies readonly (keyof OatmealInvoke)[]

export interface OatmealApi extends OatmealInvoke {
  on<K extends keyof OatmealEvents>(event: K, listener: (payload: OatmealEvents[K]) => void): () => void
}

export const invokeChannel = (method: string) => `oatmeal:${method}`
export const eventChannel = (event: string) => `oatmeal-event:${event}`
