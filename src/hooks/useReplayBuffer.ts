import { useCallback, useEffect, useRef, useState } from 'react'
import { bindHearMyselfToDevice } from '../lib/soundboardAudio'
import {
  acquireMicrophoneStream,
  acquireReplayCaptureStream,
  getMicrophoneErrorMessage,
  queryMicrophonePermission,
  releaseSystemAudioCapture,
  type ReplayCaptureConfig,
} from '../lib/replayAudioCapture'
import { useReplayBufferWithDependencies } from './useReplayBufferWithDependencies'

export type { ReplayCaptureConfig }
export { MIC_TEST_SECONDS, MIN_BUFFER_SECONDS, MAX_BUFFER_SECONDS, DEFAULT_BUFFER_SECONDS } from './useReplayBufferWithDependencies'

const dependencies = {
  useCallback, useEffect, useRef, useState,
  acquireMicrophoneStream,
  acquireReplayCaptureStream,
  getMicrophoneErrorMessage,
  queryMicrophonePermission,
  releaseSystemAudioCapture,
  bindHearMyselfToDevice,
}

export function useReplayBuffer(captureConfig: ReplayCaptureConfig) {
  return useReplayBufferWithDependencies(captureConfig, dependencies)
}
