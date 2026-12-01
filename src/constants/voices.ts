import { RecapTone, VoiceOption } from '../types/studio';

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
];

export function getDefaultVoiceForGender(gender: 'Male' | 'Female', index = 0): string {
  if (gender === 'Female') {
    return FEMALE_CHARACTER_VOICES[index % FEMALE_CHARACTER_VOICES.length].id;
  }
  return MALE_NARRATOR_VOICES[index % MALE_NARRATOR_VOICES.length].id;
}
