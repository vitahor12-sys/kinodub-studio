export type SpeakerGender = 'Male' | 'Female';

export type SegmentType = 'narration' | 'dialogue';

export type TtsProvider = 'gemini' | 'edge';

export type RecapTone = 'movie-recap' | 'documentary' | 'dramatic-dub' | 'fast-cut' | 'dialogue-only';

export type NarrationDepth = 'balanced' | 'detailed' | 'continuous';

export interface VoiceOption {
  id: string;
  name: string;
  gender: SpeakerGender;
  timbre: string;
  roleSuitability: string;
}

export interface CharacterCast {
  id: string;
  name: string;
  gender: SpeakerGender;
  description: string;
  voiceId: string;
}

export interface RecapSegment {
  id: string;
  startTime: number;
  endTime: number;
  segmentType: SegmentType;
  speakerName: string;
  speakerGender: SpeakerGender;
  sceneVisual: string;
  originalDialogue: string;
  translatedText: string;
  emotionStyle: string;
  ttsProvider?: TtsProvider;
  edgeVoiceId?: string;
  audioBase64?: string;
  audioDuration?: number;
  serverAudioId?: string;
  isSynthesizing?: boolean;
  synthesisError?: string;
}

export interface ProjectAnalysis {
  title: string;
  shortDescription?: string;
  hashtags?: string[];
  tags?: string[];
  detectedSourceLanguage: string;
  synopsis: string;
  videoDurationSeconds: number;
  serverVideoId?: string;
  characters: CharacterCast[];
  segments: RecapSegment[];
}
