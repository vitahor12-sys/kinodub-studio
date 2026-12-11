import { NarrationDepth, RecapTone, VoiceOption } from '../types/studio';

export const MALE_NARRATOR_VOICES: VoiceOption[] = [
  {
    id: 'Charon',
    name: 'Charon',
    gender: 'Male',
    timbre: 'Deep, resonant baritone',
    roleSuitability: 'Main movie recap narrator & suspense storytelling',
  },
  {
    id: 'Fenrir',
    name: 'Fenrir',
    gender: 'Male',
    timbre: 'Warm, grounded tenor',
    roleSuitability: 'Documentary & character-driven narrative recap',
  },
  {
    id: 'Puck',
    name: 'Puck',
    gender: 'Male',
    timbre: 'Crisp, agile mid-range',
    roleSuitability: 'Fast-paced recap & energetic breakdown',
  },
];

export const FEMALE_CHARACTER_VOICES: VoiceOption[] = [
  {
    id: 'Kore',
    name: 'Kore',
    gender: 'Female',
    timbre: 'Clear, poised alto',
    roleSuitability: 'Dramatic lead dialogue & emotional scenes',
  },
  {
    id: 'Zephyr',
    name: 'Zephyr',
    gender: 'Female',
    timbre: 'Bright, expressive soprano',
    roleSuitability: 'Conversational & energetic character lines',
  },
];

export const ALL_VOICES: VoiceOption[] = [
  ...MALE_NARRATOR_VOICES,
  ...FEMALE_CHARACTER_VOICES,
];

export const TARGET_LANGUAGES = [
  'English',
  'Spanish',
  'French',
  'German',
  'Portuguese',
  'Japanese',
  'Korean',
  'Mandarin Chinese',
  'Hindi',
  'Arabic',
  'Italian',
  'Vietnamese',
  'Thai',
  'Indonesian',
  'Khmer',
  'Tagalog',
  'Russian',
  'Turkish',
] as const;

export const RECAP_TONES: { id: RecapTone; label: string; summary: string }[] = [
  {
    id: 'movie-recap',
    label: 'Cinematic Recap',
    summary: 'Engaging third-person storytelling balanced with key character lines.',
  },
  {
    id: 'dramatic-dub',
    label: 'Scene-Focused Dub',
    summary: 'Prioritizes character dialogue dubbing with concise narrator bridges.',
  },
  {
    id: 'documentary',
    label: 'Documentary',
    summary: 'Measured, analytical voiceover explaining actions and visual details.',
  },
  {
    id: 'fast-cut',
    label: 'Fast-Paced Summary',
    summary: 'Punchy, brisk narration engineered for short-form social recaps.',
  },
  {
    id: 'dialogue-only',
    label: 'Pure Dialogue Dub (No Narrator)',
    summary: 'Translates and dubs ONLY spoken character/people dialogue with zero storytelling narration.',
  },
];

export const NARRATION_DEPTHS: { id: NarrationDepth; label: string; summary: string }[] = [
  {
    id: 'detailed',
    label: 'Detailed Story Flow',
    summary: 'Calm, clear narration with generous silent pauses (1.5s–4.5s) like Balanced Recap for effortless listening.',
  },
  {
    id: 'continuous',
    label: 'Continuous Play-by-Play',
    summary: 'Steady scene-by-scene storytelling with calm pacing and generous silent pauses (1.5s–4.5s) between scenes.',
  },
  {
    id: 'balanced',
    label: 'Balanced Recap',
    summary: 'Moderate narration density leaving wider pauses (1.5s–4.5s) for original background sound.',
  },
];

export function getDefaultVoiceForGender(gender: 'Male' | 'Female', index = 0): string {
  if (gender === 'Female') {
    return FEMALE_CHARACTER_VOICES[index % FEMALE_CHARACTER_VOICES.length].id;
  }
  return MALE_NARRATOR_VOICES[index % MALE_NARRATOR_VOICES.length].id;
}

export const EDGE_TTS_VOICE_OPTIONS: {
  id: string;
  label: string;
  gender: 'Male' | 'Female';
}[] = [
  { id: 'km-KH-PisethNeural', label: 'Khmer · Piseth (Male)', gender: 'Male' },
  { id: 'km-KH-SreymomNeural', label: 'Khmer · Sreymom (Female)', gender: 'Female' },
  { id: 'en-US-AndrewNeural', label: 'English · Andrew (Male)', gender: 'Male' },
  { id: 'en-US-AvaNeural', label: 'English · Ava (Female)', gender: 'Female' },
  { id: 'zh-CN-YunxiNeural', label: 'Chinese · Yunxi (Male)', gender: 'Male' },
  { id: 'zh-CN-XiaoxiaoNeural', label: 'Chinese · Xiaoxiao (Female)', gender: 'Female' },
  { id: 'th-TH-NiwatNeural', label: 'Thai · Niwat (Male)', gender: 'Male' },
  { id: 'th-TH-PremwadeeNeural', label: 'Thai · Premwadee (Female)', gender: 'Female' },
  { id: 'vi-VN-NamMinhNeural', label: 'Vietnamese · NamMinh (Male)', gender: 'Male' },
  { id: 'vi-VN-HoaiMyNeural', label: 'Vietnamese · HoaiMy (Female)', gender: 'Female' },
];
