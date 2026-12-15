import 'dotenv/config';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import multer from 'multer';
import { GoogleGenAI, ThinkingLevel, Type, createPartFromUri } from '@google/genai';
import { EdgeTTS } from '@andresaya/edge-tts';
import {
  buildServerMasterWavFile,
  ensureFfmpegBinary,
  extractAnalysisChunk,
  extractGapRecoveryClip,
  generateAssSubtitleFile,
  probeMediaFile,
  runServerMp4Export,
  type ServerExportSegment,
} from './serverMedia.ts';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT || 3000);
const UPLOAD_DIR = path.join(os.tmpdir(), 'kinodub-uploads');
const TTS_CACHE_DIR = path.join(os.tmpdir(), 'kinodub-tts');
const EXPORT_DIR = path.join(os.tmpdir(), 'kinodub-exports');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });
fs.mkdirSync(EXPORT_DIR, { recursive: true });

const ALLOWED_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'video/ogg',
  'video/mpeg',
  'video/x-msvideo',
  'video/avi',
  'video/3gpp',
]);

const EXTENSION_MIME_MAP: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
  '.ogg': 'video/ogg',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
  '.avi': 'video/x-msvideo',
  '.3gp': 'video/3gpp',
};

const MALE_VOICES = new Set(['Charon', 'Fenrir', 'Puck']);
const ALL_VOICES = new Set(['Charon', 'Fenrir', 'Puck', 'Kore', 'Zephyr']);

function normalizeHashtags(raw: unknown): string[] {
  const rawList: string[] = Array.isArray(raw)
    ? raw.map((item) => String(item ?? ''))
    : typeof raw === 'string'
      ? raw.split(/[\s,;\r\n]+/)
      : [];

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    const cleaned = item
      .trim()
      .replace(/^#+/, '')
      // Preserve Unicode letters, combining marks/vowels (Khmer, Thai, Lao, Arabic, etc.), digits & underscores
      .replace(/[^\p{L}\p{M}\p{N}_]+/gu, '');
    if (!cleaned) continue;
    const tag = `#${cleaned}`;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 15) break;
  }
  return out;
}

function normalizeTags(raw: unknown): string[] {
  const rawList: string[] = Array.isArray(raw)
    ? raw.map((item) => String(item ?? ''))
    : typeof raw === 'string'
      ? raw.split(/[,\r\n]+/)
      : [];

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    const cleaned = item.trim().replace(/^#+/, '').replace(/\s+/g, ' ');
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 20) break;
  }
  return out;
}

function buildStrictMetadataDirective(targetLanguage: string): string {
  const isEnglish = targetLanguage.trim().toLowerCase() === 'english';
  return isEnglish
    ? 'STRICT LANGUAGE RULE FOR METADATA: Write title, shortDescription, ALL 10-14 #hashtags (mix of popular trend + story-hook keywords), and ALL 12-18 SEO tags (plain phrases without #) naturally in English.'
    : `STRICT LANGUAGE RULE FOR METADATA: You MUST write ALL 4 fields (title, shortDescription, ALL 10-14 #hashtags, and ALL 12-18 SEO tags) strictly in ${targetLanguage} (using ${targetLanguage} native script and words)! Do NOT write English hashtags (never copy English examples) or English tags when Target Language is ${targetLanguage}—write popular trend hashtags and story-hook hashtags natively in ${targetLanguage} without spaces inside each #hashtag.`;
}

function sampleTimelineSegments(segments: unknown[], maxCount = 75): Record<string, unknown>[] {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  if (segments.length <= maxCount) {
    return segments as Record<string, unknown>[];
  }
  const sampled: Record<string, unknown>[] = [];
  const step = (segments.length - 1) / (maxCount - 1);
  const used = new Set<number>();
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.min(segments.length - 1, Math.round(i * step));
    if (!used.has(idx)) {
      used.add(idx);
      sampled.push(segments[idx] as Record<string, unknown>);
    }
  }
  return sampled;
}

function formatHhMmSs(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

const ANALYSIS_MODELS = [
  ...(process.env.GEMINI_ANALYSIS_MODEL ? [process.env.GEMINI_ANALYSIS_MODEL] : []),
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
  'gemini-3.1-pro-preview',
];

function parseGeminiApiKeys(rawValue: string | undefined): string[] {
  const raw = (rawValue || '').trim();
  if (!raw) return [];

  let candidates: string[] = [];
  if (raw.startsWith('[') && raw.endsWith(']')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        candidates = parsed.map((item) => String(item ?? ''));
      }
    } catch {
      // Support unquoted bracket lists in .env such as GEMINI_API_KEY=[key1, key2, key3]
      const inner = raw.slice(1, -1);
      candidates = inner.split(/[\s,;\r\n]+/);
    }
  } else {
    candidates = raw.split(/[\s,;\r\n]+/);
  }

  const seen = new Set<string>();
  const keys: string[] = [];
  for (const item of candidates) {
    const cleaned = item.replace(/^['"]+|['"]+$/g, '').trim();
    if (!cleaned || cleaned === 'MY_GEMINI_API_KEY' || seen.has(cleaned)) {
      continue;
    }
    seen.add(cleaned);
    keys.push(cleaned);
  }
  return keys;
}

function getGeminiApiKeys(): string[] {
  const keys = parseGeminiApiKeys(process.env.GEMINI_API_KEY);
  if (keys.length === 0) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please add it in Settings > Secrets or set GEMINI_API_KEY=[key1, key2] in .env.'
    );
  }
  return keys;
}

function createAiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function extractFullErrorText(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current; depth++) {
    if (current instanceof Error) {
      parts.push(current.message);
      const withCode = current as Error & { code?: string; status?: number; cause?: unknown };
      if (withCode.code) parts.push(String(withCode.code));
      if (withCode.status) parts.push(String(withCode.status));
      current = withCode.cause;
    } else if (typeof current === 'object') {
      const obj = current as { message?: unknown; code?: unknown; cause?: unknown };
      if (obj.message) parts.push(String(obj.message));
      if (obj.code) parts.push(String(obj.code));
      current = obj.cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join(' ');
}

function isTransientApiError(err: unknown): boolean {
  const lower = extractFullErrorText(err).toLowerCase();
  return (
    lower.includes('429') ||
    lower.includes('500') ||
    lower.includes('502') ||
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('unavailable') ||
    lower.includes('resource_exhausted') ||
    lower.includes('deadline_exceeded') ||
    lower.includes('internal') ||
    lower.includes('fetch failed') ||
    lower.includes('failed to fetch') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('epipe') ||
    lower.includes('eai_again') ||
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('und_err_') ||
    lower.includes('socket hang up') ||
    lower.includes('socket') ||
    lower.includes('terminated') ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('unexpected end of json') ||
    lower.includes('unterminated string in json')
  );
}

function isKeyOrQuotaRejectionError(err: unknown): boolean {
  const msg = extractFullErrorText(err).toUpperCase();
  return (
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('QUOTA') ||
    msg.includes('RATE_LIMIT') ||
    msg.includes('API_KEY_INVALID') ||
    msg.includes('API KEY NOT VALID') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('UNAUTHORIZED') ||
    msg.includes('UNAUTHENTICATED') ||
    msg.includes('401') ||
    msg.includes('403') ||
    msg.includes('BILLING')
  );
}

function isFallbackEligibleError(err: unknown, hasNextKey = false): boolean {
  if (hasNextKey && isKeyOrQuotaRejectionError(err)) {
    return false;
  }
  if (isTransientApiError(err)) return true;
  const msg = extractFullErrorText(err);
  return msg.includes('404') || msg.includes('NOT_FOUND');
}

async function withRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 3,
  skipKeyQuotaRetry = false
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      lastError = err;
      if (skipKeyQuotaRetry && isKeyOrQuotaRejectionError(err)) {
        throw err;
      }
      if (!isTransientApiError(err) || attempt === maxAttempts) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 600);
      const delayMs = 2000 * Math.pow(2, attempt - 1) + jitter;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastError;
}

async function withModelFallback<T>(
  models: string[],
  fn: (model: string) => Promise<T>,
  hasNextKey = false
): Promise<T> {
  const uniqueModels = Array.from(new Set(models));
  let lastError: unknown;
  for (let i = 0; i < uniqueModels.length; i++) {
    const model = uniqueModels[i];
    const isLast = i === uniqueModels.length - 1;
    const attempts = isLast && !hasNextKey ? 4 : hasNextKey ? 2 : 2;
    try {
      return await withRetry(() => fn(model), attempts, hasNextKey);
    } catch (err: unknown) {
      lastError = err;
      if (isLast || !isFallbackEligibleError(err, hasNextKey)) {
        throw err;
      }
      console.warn(`Model ${model} unavailable (${err instanceof Error ? err.message : err}); falling back to ${uniqueModels[i + 1]}.`);
    }
  }
  throw lastError;
}

interface KeyAttemptContext {
  ai: GoogleGenAI;
  keyIndex: number;
  totalKeys: number;
  hasNextKey: boolean;
}

type KeyTelemetryStatus = 'ready' | 'active' | 'rate_limited' | 'invalid' | 'error';

interface KeyTelemetryEntry {
  keyNumber: number;
  status: KeyTelemetryStatus;
  successCount: number;
  errorCount: number;
  lastError?: string;
  lastUsedAt?: number;
}

interface KeyRotationEvent {
  id: string;
  timestamp: number;
  type: 'switch' | 'error';
  fromKey: number;
  toKey?: number;
  totalKeys: number;
  message: string;
}

const geminiTelemetry = {
  activeKeyNumber: null as number | null,
  keys: [] as KeyTelemetryEntry[],
  recentEvents: [] as KeyRotationEvent[],
};

function syncGeminiTelemetryKeys(totalKeys: number) {
  if (geminiTelemetry.keys.length === totalKeys) return;
  const next: KeyTelemetryEntry[] = [];
  for (let i = 0; i < totalKeys; i++) {
    const existing = geminiTelemetry.keys[i];
    next.push(
      existing || {
        keyNumber: i + 1,
        status: 'ready',
        successCount: 0,
        errorCount: 0,
      }
    );
  }
  geminiTelemetry.keys = next;
  if (geminiTelemetry.activeKeyNumber && geminiTelemetry.activeKeyNumber > totalKeys) {
    geminiTelemetry.activeKeyNumber = null;
  }
}

function classifyKeyErrorStatus(err: unknown): KeyTelemetryStatus {
  const upper = extractFullErrorText(err).toUpperCase();
  if (
    upper.includes('429') ||
    upper.includes('RESOURCE_EXHAUSTED') ||
    upper.includes('QUOTA') ||
    upper.includes('RATE_LIMIT')
  ) {
    return 'rate_limited';
  }
  if (
    upper.includes('API_KEY_INVALID') ||
    upper.includes('API KEY NOT VALID') ||
    upper.includes('PERMISSION_DENIED') ||
    upper.includes('401') ||
    upper.includes('403')
  ) {
    return 'invalid';
  }
  return 'error';
}

function recordGeminiKeySuccess(keyIndex: number, totalKeys: number) {
  syncGeminiTelemetryKeys(totalKeys);
  const keyNumber = keyIndex + 1;
  geminiTelemetry.activeKeyNumber = keyNumber;
  const now = Date.now();
  for (const entry of geminiTelemetry.keys) {
    if (entry.keyNumber === keyNumber) {
      entry.status = 'active';
      entry.successCount += 1;
      entry.lastError = undefined;
      entry.lastUsedAt = now;
    } else if (entry.status === 'active') {
      entry.status = 'ready';
    }
  }
}

function recordGeminiKeyFailure(
  keyIndex: number,
  totalKeys: number,
  err: unknown,
  nextKeyIndex?: number
) {
  syncGeminiTelemetryKeys(totalKeys);
  const keyNumber = keyIndex + 1;
  const status = classifyKeyErrorStatus(err);
  const rawMsg = err instanceof Error ? err.message : String(err);
  const shortMsg = rawMsg.replace(/\s+/g, ' ').trim().slice(0, 140);
  const now = Date.now();

  const entry = geminiTelemetry.keys[keyIndex];
  if (entry) {
    entry.status = status;
    entry.errorCount += 1;
    entry.lastError = shortMsg;
    entry.lastUsedAt = now;
  }

  const event: KeyRotationEvent = {
    id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: now,
    type: nextKeyIndex !== undefined ? 'switch' : 'error',
    fromKey: keyNumber,
    toKey: nextKeyIndex !== undefined ? nextKeyIndex + 1 : undefined,
    totalKeys,
    message:
      nextKeyIndex !== undefined
        ? `Key #${keyNumber}/${totalKeys} failed (${shortMsg}) -> switched to Key #${nextKeyIndex + 1}/${totalKeys}`
        : `Key #${keyNumber}/${totalKeys} failed (${shortMsg})`,
  };
  geminiTelemetry.recentEvents.unshift(event);
  if (geminiTelemetry.recentEvents.length > 20) {
    geminiTelemetry.recentEvents.length = 20;
  }
}

async function withApiKeyFallback<T>(
  fn: (ctx: KeyAttemptContext) => Promise<T>
): Promise<T> {
  const keys = getGeminiApiKeys();
  syncGeminiTelemetryKeys(keys.length);
  let lastError: unknown;

  for (let i = 0; i < keys.length; i++) {
    const ai = createAiClient(keys[i]);
    const hasNextKey = i < keys.length - 1;
    try {
      const result = await fn({
        ai,
        keyIndex: i,
        totalKeys: keys.length,
        hasNextKey,
      });
      recordGeminiKeySuccess(i, keys.length);
      return result;
    } catch (err: unknown) {
      lastError = err;
      recordGeminiKeyFailure(i, keys.length, err, hasNextKey ? i + 1 : undefined);
      if (!hasNextKey) {
        throw err;
      }
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(
        `Gemini API key #${i + 1}/${keys.length} failed (${reason}); switching to key #${i + 2}/${keys.length}.`
      );
    }
  }

  throw lastError;
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, UPLOAD_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeExt = EXTENSION_MIME_MAP[ext] ? ext : '.mp4';
    cb(null, `${crypto.randomUUID()}${safeExt}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 250 * 1024 * 1024, // 250MB
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_VIDEO_MIMES.has(file.mimetype) || Boolean(EXTENSION_MIME_MAP[ext])) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported video format. Please upload MP4, WebM, MOV, MKV, or AVI.'));
    }
  },
});

const uploadExportVideo = multer({
  storage,
  limits: {
    fileSize: 500 * 1024 * 1024, // 500MB for rendered WebM->MP4 conversion
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (
      ALLOWED_VIDEO_MIMES.has(file.mimetype) ||
      Boolean(EXTENSION_MIME_MAP[ext]) ||
      file.mimetype === 'application/octet-stream'
    ) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported export stream format for MP4 conversion.'));
    }
  },
});

function resolveMimeType(file: Express.Multer.File): string {
  if (ALLOWED_VIDEO_MIMES.has(file.mimetype)) {
    return file.mimetype;
  }
  const ext = path.extname(file.originalname).toLowerCase();
  return EXTENSION_MIME_MAP[ext] || 'video/mp4';
}

function getToneDirective(tone: string): string {
  switch (tone) {
    case 'dialogue-only':
      return 'PURE DIALOGUE DUBBING ONLY — ZERO NARRATOR: Translate ONLY the actual words spoken by people/characters in the video audio. NEVER generate "narration" or "Narrator" segments, and NEVER narrate silent visual actions.';
    case 'dramatic-dub':
      return 'Prioritize dubbing spoken character dialogue accurately with expressive emotional delivery, while using vivid Male Narrator bridges before, between, and after scenes to explain silent acting, facial reactions, and visual transitions continuously.';
    case 'documentary':
      return 'Deliver an informative, observant documentary-style narration explaining visual actions, atmosphere, motivations, and context in rich detail across the entire timeline, interspersed with key translated character quotes.';
    case 'fast-cut':
      return 'Write energetic, vivid, continuous movie-recap narration that hooks viewers immediately, describing every visual beat and action rapidly with smooth story connectors and crisp character dialogue inserts.';
    case 'movie-recap':
    default:
      return 'Write a compelling, richly descriptive cinematic movie-recap script in third-person storytelling (Narrator, strictly Male), continuously narrating visual actions, character emotions, and plot progression while seamlessly switching to dubbed character dialogue when key characters speak on screen.';
  }
}

function getDepthDirective(depth: string, durationSeconds: number): string {
  const hasDur = Number.isFinite(durationSeconds) && durationSeconds > 0;
  switch (depth) {
    case 'continuous': {
      const targetSegs = hasDur
        ? `Aim for roughly ${Math.max(4, Math.round(durationSeconds / 7.5))} to ${Math.max(6, Math.round(durationSeconds / 5.5))} scenes spanning 0.0s to ${durationSeconds.toFixed(1)}s`
        : 'Cover visual beats across the timeline with comfortable pauses';
      return [
        'NARRATION DEPTH — CONTINUOUS PLAY-BY-PLAY (CALM PACING & BREATHING PAUSES):',
        `- Cover 68%–80% of the entire video duration from start through the final scene, leaving plenty of silent breathing room like Balanced Recap. ${targetSegs}.`,
        '- SCENE-TO-SCENE DELAY: Leave comfortable silent pauses of 1.5s–4.5s (strictly <= 6.0 seconds max) after each scene finishes speaking before starting the next scene so viewers can absorb the picture and sound.',
        '- CALM SPOKEN SPEED: Write clear, concise, easy-to-understand narration describing character actions, expressions, and key objects/props at an unhurried ~1.6–1.9 words/sec so TTS never sounds rushed.',
      ].join('\n');
    }
    case 'balanced': {
      const targetSegs = hasDur
        ? `Aim for roughly ${Math.max(3, Math.round(durationSeconds / 8.5))} to ${Math.max(5, Math.round(durationSeconds / 6.0))} scenes spanning 0.0s to ${durationSeconds.toFixed(1)}s`
        : 'Cover each major scene beat cleanly';
      return [
        'NARRATION DEPTH — BALANCED RECAP:',
        `- Cover 65%–78% of the video timeline from start through the final scene. ${targetSegs}.`,
        '- SCENE-TO-SCENE DELAY: Leave generous silent pauses of 1.5s–4.5s (strictly <= 6.0 seconds max) between the end of one scene and the start of the next.',
        '- CALM SPOKEN SPEED: Describe key character actions and important objects/props clearly at a relaxed ~1.6–1.9 words/sec with plenty of room for background audio.',
      ].join('\n');
    }
    case 'detailed':
    default: {
      const targetSegs = hasDur
        ? `Aim for roughly ${Math.max(4, Math.round(durationSeconds / 8.0))} to ${Math.max(6, Math.round(durationSeconds / 5.8))} scenes spanning 0.0s to ${durationSeconds.toFixed(1)}s`
        : 'Break key visual actions and dialogue into clear, connected scenes with pauses';
      return [
        'NARRATION DEPTH — DETAILED STORY FLOW (WITH NATURAL PAUSES):',
        `- Cover 68%–80% of the entire video duration from 0.0s through the final scene, leaving generous silent pauses just like Balanced Recap so narration never feels rushed. ${targetSegs}.`,
        '- SCENE-TO-SCENE DELAY: Leave natural silent pauses of 1.5s–4.5s (strictly <= 6.0 seconds max) between the end of one scene (after its TTS finishes) and the start of the next scene.',
        '- CALM, CLEAR STORYTELLING: Describe WHO is acting, key expressions, visible objects/props, and smooth cause-and-effect connections using concise, natural spoken sentences (~1.6–1.9 words/sec) so TTS speaks calmly at normal speed and is effortless to understand.',
      ].join('\n');
    }
  }
}

interface NormalizedCharacter {
  id: string;
  name: string;
  gender: 'Male' | 'Female';
  description: string;
  voiceId: string;
}

interface NormalizedSegment {
  id: string;
  startTime: number;
  endTime: number;
  segmentType: 'narration' | 'dialogue';
  speakerName: string;
  speakerGender: 'Male' | 'Female';
  sceneVisual: string;
  originalDialogue: string;
  translatedText: string;
  emotionStyle: string;
}

function getDefaultVoice(gender: string, index: number): string {
  if (gender === 'Female') {
    const female = ['Kore', 'Zephyr'];
    return female[index % female.length];
  }
  const male = ['Charon', 'Fenrir', 'Puck'];
  return male[index % male.length];
}

function normalizeCharactersAndSegments(
  rawChars: unknown[],
  rawSegments: unknown[],
  durationLimit: number,
  existingCharacters?: NormalizedCharacter[],
  dialogueOnly = false
): { characters: NormalizedCharacter[]; segments: NormalizedSegment[] } {
  const characterMap = new Map<string, NormalizedCharacter>();
  let maleIdx = dialogueOnly ? 0 : 1; // offset from Charon narrator when narration is active
  let femaleIdx = 0;

  if (Array.isArray(existingCharacters)) {
    for (const ch of existingCharacters) {
      const name = String(ch?.name || '').trim();
      if (!name || name.toLowerCase() === 'narrator') continue;
      const gender: 'Male' | 'Female' = ch.gender === 'Female' ? 'Female' : 'Male';
      if (gender === 'Female') femaleIdx++;
      else maleIdx++;
      characterMap.set(name.toLowerCase(), {
        id: ch.id || crypto.randomUUID(),
        name,
        gender,
        description: String(ch.description || 'Speaking character in scene'),
        voiceId: ALL_VOICES.has(ch.voiceId)
          ? ch.voiceId
          : getDefaultVoice(gender, gender === 'Female' ? femaleIdx - 1 : maleIdx - 1),
      });
    }
  }

  for (const ch of rawChars) {
    const item = ch as Record<string, unknown>;
    const name = String(item?.name || '').trim();
    if (!name || name.toLowerCase() === 'narrator') continue;
    if (characterMap.has(name.toLowerCase())) continue;
    const gender: 'Male' | 'Female' =
      String(item?.gender).toLowerCase() === 'female' ? 'Female' : 'Male';
    const voiceId =
      gender === 'Female' ? getDefaultVoice('Female', femaleIdx++) : getDefaultVoice('Male', maleIdx++);
    characterMap.set(name.toLowerCase(), {
      id: crypto.randomUUID(),
      name,
      gender,
      description: String(item?.description || 'Speaking character in scene'),
      voiceId,
    });
  }

  const maxDur = Number.isFinite(durationLimit) && durationLimit > 0 ? durationLimit : 0;
  const minSegDuration = dialogueOnly ? 0.5 : 0.8;

  const mapped: NormalizedSegment[] = rawSegments
    .map((raw, idx): NormalizedSegment | null => {
      const seg = raw as Record<string, unknown>;
      const isDialogue = String(seg?.segmentType).toLowerCase() === 'dialogue';
      const rawSpeaker = String(seg?.speakerName || '').trim();
      const origLine = String(seg?.originalDialogue || '').trim();

      if (dialogueOnly) {
        if (
          !isDialogue ||
          rawSpeaker.toLowerCase() === 'narrator' ||
          origLine.toLowerCase().startsWith('[visual action')
        ) {
          return null;
        }
      }

      let rawStart = Math.max(0, Number(seg?.startTime ?? 0));
      let rawEnd = Math.max(rawStart + minSegDuration, Number(seg?.endTime ?? rawStart + 3.0));

      if (maxDur > 0) {
        rawStart = Math.min(rawStart, Math.max(0, maxDur - minSegDuration));
        rawEnd = Math.min(maxDur, Math.max(rawStart + minSegDuration, rawEnd));
      }

      const preservedId =
        typeof seg?.id === 'string' && seg.id.trim()
          ? seg.id.trim()
          : `seg-${idx + 1}-${crypto.randomUUID().slice(0, 6)}`;

      if (!isDialogue) {
        return {
          id: preservedId,
          startTime: Number(rawStart.toFixed(2)),
          endTime: Number(rawEnd.toFixed(2)),
          segmentType: 'narration' as const,
          speakerName: 'Narrator',
          speakerGender: 'Male' as const,
          sceneVisual: String(seg?.sceneVisual || ''),
          originalDialogue: String(seg?.originalDialogue || '[Visual Action]'),
          translatedText: String(seg?.translatedText || '').trim(),
          emotionStyle: String(seg?.emotionStyle || 'Engaging cinematic male narrator'),
        };
      }

      const charName = rawSpeaker || 'Speaker 1';
      const gender: 'Male' | 'Female' =
        String(seg?.speakerGender).toLowerCase() === 'female' ? 'Female' : 'Male';

      if (!characterMap.has(charName.toLowerCase())) {
        const voiceId =
          gender === 'Female'
            ? getDefaultVoice('Female', femaleIdx++)
            : getDefaultVoice('Male', maleIdx++);
        characterMap.set(charName.toLowerCase(), {
          id: crypto.randomUUID(),
          name: charName,
          gender,
          description: 'Speaking character detected in scene',
          voiceId,
        });
      }

      const mappedChar = characterMap.get(charName.toLowerCase())!;

      return {
        id: preservedId,
        startTime: Number(rawStart.toFixed(2)),
        endTime: Number(rawEnd.toFixed(2)),
        segmentType: 'dialogue' as const,
        speakerName: mappedChar.name,
        speakerGender: mappedChar.gender,
        sceneVisual: String(seg?.sceneVisual || ''),
        originalDialogue: origLine,
        translatedText: String(seg?.translatedText || '').trim(),
        emotionStyle: String(seg?.emotionStyle || 'Expressive natural character delivery'),
      };
    })
    .filter((s): s is NormalizedSegment => Boolean(s && s.translatedText.length > 0))
    .sort((a, b) => a.startTime - b.startTime);

  // Resolve any accidental overlaps cleanly while keeping segments anchored to video picture timestamps
  const stabilized: NormalizedSegment[] = [];
  for (const seg of mapped) {
    if (stabilized.length === 0) {
      stabilized.push(seg);
      continue;
    }
    const prev = stabilized[stabilized.length - 1];
    if (seg.startTime < prev.endTime + 0.08) {
      if (seg.startTime >= prev.startTime + 0.9) {
        prev.endTime = Number((seg.startTime - 0.08).toFixed(2));
      } else {
        const shiftedStart = Number((prev.endTime + 0.08).toFixed(2));
        if (maxDur > 0 && shiftedStart >= maxDur - 0.4) {
          continue;
        }
        seg.startTime = shiftedStart;
        seg.endTime = Number(
          Math.max(
            seg.startTime + minSegDuration,
            maxDur > 0 ? Math.min(maxDur, seg.endTime) : seg.endTime
          ).toFixed(2)
        );
      }
    }
    stabilized.push(seg);
  }

  return {
    characters: Array.from(characterMap.values()),
    segments: stabilized,
  };
}

function getErrorMessage(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const full = extractFullErrorText(err);
  if (raw.includes('GEMINI_API_KEY')) {
    return { status: 500, message: raw };
  }
  if (full.includes('API_KEY_INVALID') || full.includes('PERMISSION_DENIED')) {
    return {
      status: 403,
      message: 'Gemini API key is invalid or unauthorized. Check Settings > Secrets.',
    };
  }
  if (full.includes('RESOURCE_EXHAUSTED') || full.includes('429')) {
    return {
      status: 429,
      message: 'Rate limit reached on the Gemini API. Wait a few seconds and try again.',
    };
  }
  if (full.includes('UNAVAILABLE') || full.includes('503')) {
    return {
      status: 503,
      message: 'Gemini models are temporarily experiencing high demand. Please try again in a few moments.',
    };
  }
  if (full.toLowerCase().includes('fetch failed')) {
    return {
      status: 502,
      message: `Network connection to Gemini interrupted (${full.trim()}). Click Extract again to resume from your saved progress.`,
    };
  }
  return { status: 500, message: raw || 'Unexpected server error.' };
}

interface UploadedVideoRecord {
  id: string;
  filePath: string;
  filename: string;
  mimeType: string;
  totalSize: number;
  uploadedBytes: number;
  durationSeconds: number;
  width: number;
  height: number;
  hasAudio: boolean;
  createdAt: number;
}

interface AnalysisResumeInfo {
  completedParts: number;
  totalParts: number;
  nextPart: number;
  progressPct: number;
  segmentsCount: number;
}

interface AnalysisJobRecord {
  id: string;
  status: 'queued' | 'running' | 'paused' | 'completed' | 'failed';
  progressPct: number;
  statusMessage: string;
  segmentsCount: number;
  pauseRequested?: boolean;
  resumeInfo?: AnalysisResumeInfo;
  partialResult?: unknown;
  result?: unknown;
  error?: string;
  createdAt: number;
}

interface ExportJobRecord {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  progressPct: number;
  statusMessage: string;
  format: 'mp4' | 'wav';
  outputPath?: string;
  downloadName?: string;
  error?: string;
  createdAt: number;
}

interface AnalysisCheckpointRecord {
  nextChunkIndex: number;
  totalChunks: number;
  effectiveTotal: number;
  isDialogueOnly: boolean;
  targetLanguage: string;
  mergedCharacters: NormalizedCharacter[];
  allSegments: NormalizedSegment[];
  detectedSourceLanguage: string;
  partSynopses: string[];
  updatedAt: number;
}

const uploadedVideos = new Map<string, UploadedVideoRecord>();
const analysisJobs = new Map<string, AnalysisJobRecord>();
const exportJobs = new Map<string, ExportJobRecord>();
const analysisCheckpoints = new Map<string, AnalysisCheckpointRecord>();

function getUploadMetaPath(id: string): string {
  return path.join(UPLOAD_DIR, `meta-${id}.json`);
}

function saveUploadedVideoRecord(rec: UploadedVideoRecord): void {
  uploadedVideos.set(rec.id, rec);
  try {
    fs.writeFileSync(getUploadMetaPath(rec.id), JSON.stringify(rec), 'utf8');
  } catch {
    // ignore disk metadata write failure
  }
}

function getUploadedVideoRecord(id: string): UploadedVideoRecord | null {
  const cleanId = String(id || '').trim();
  if (!cleanId) return null;
  const cached = uploadedVideos.get(cleanId);
  if (cached && fs.existsSync(cached.filePath)) {
    return cached;
  }
  const metaPath = getUploadMetaPath(cleanId);
  if (fs.existsSync(metaPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as UploadedVideoRecord;
      if (parsed && parsed.filePath && fs.existsSync(parsed.filePath)) {
        uploadedVideos.set(cleanId, parsed);
        return parsed;
      }
    } catch {
      // ignore corrupt meta
    }
  }
  return null;
}

function buildCheckpointKey(params: {
  filename: string;
  totalSize: number;
  targetLanguage: string;
  recapTone: string;
  narrationDepth: string;
}): string {
  return `${params.filename}|${params.totalSize}|${params.targetLanguage}|${params.recapTone}|${params.narrationDepth}`;
}

function getCheckpointDiskPath(key: string): string {
  const hash = crypto.createHash('sha1').update(key).digest('hex');
  return path.join(UPLOAD_DIR, `cp-${hash}.json`);
}

function loadAnalysisCheckpoint(key: string): AnalysisCheckpointRecord | null {
  const cached = analysisCheckpoints.get(key);
  if (cached) return cached;
  const cpPath = getCheckpointDiskPath(key);
  if (fs.existsSync(cpPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cpPath, 'utf8')) as AnalysisCheckpointRecord;
      if (parsed && Array.isArray(parsed.allSegments)) {
        analysisCheckpoints.set(key, parsed);
        return parsed;
      }
    } catch {
      // ignore corrupt checkpoint
    }
  }
  return null;
}

function saveAnalysisCheckpoint(key: string, cp: AnalysisCheckpointRecord): void {
  analysisCheckpoints.set(key, cp);
  try {
    fs.writeFileSync(getCheckpointDiskPath(key), JSON.stringify(cp), 'utf8');
  } catch {
    // ignore disk checkpoint write failure
  }
}

function deleteAnalysisCheckpoint(key: string): void {
  analysisCheckpoints.delete(key);
  try {
    const cpPath = getCheckpointDiskPath(key);
    if (fs.existsSync(cpPath)) fs.unlinkSync(cpPath);
  } catch {
    // ignore cleanup errors
  }
}

async function generateMetadataWithGemini(params: {
  title?: string;
  synopsis?: string;
  detectedSourceLanguage?: string;
  targetLanguage: string;
  recapTone?: string;
  segments: unknown[];
}): Promise<{
  title: string;
  shortDescription: string;
  hashtags: string[];
  tags: string[];
}> {
  const lang = params.targetLanguage.trim() || 'English';
  const sampled = sampleTimelineSegments(params.segments, 75);
  const compactContext = sampled.map((s) => ({
    time: formatHhMmSs(Number(s.startTime || 0)),
    type: String(s.segmentType || ''),
    speaker: String(s.speakerName || ''),
    visual: String(s.sceneVisual || '').slice(0, 140),
    line: String(s.translatedText || s.originalDialogue || '').slice(0, 180),
  }));

  const prompt = [
    `Based on this analyzed video script and visual breakdown, create high-performing publishing metadata strictly in ${lang}.`,
    `Source language context: ${String(params.detectedSourceLanguage || 'Foreign Language')}.`,
    `Video format/tone: ${String(params.recapTone || 'movie-recap')}.`,
    params.title ? `Current working title: ${String(params.title)}` : '',
    params.synopsis ? `Current synopsis: ${String(params.synopsis)}` : '',
    '',
    buildStrictMetadataDirective(lang),
    '',
    'Generate all 4 items strictly tailored to this exact video analysis:',
    `1. title: A catchy, high-CTR movie/video hook title written in ${lang} (curiosity gap, emotional stakes, no clickbait lies).`,
    `2. shortDescription: A punchy 2-4 sentence description written in ${lang} summarizing the core story hook, character conflict, and why viewers should watch until the end.`,
    `3. hashtags: 10-14 hashtags starting with # written in ${lang} combining popular trend tags AND specific plot/genre/hook keywords from this video (NO spaces inside a single hashtag).`,
    `4. tags: 12-18 popular searchable upload keyword tags (plain words/phrases WITHOUT #) written in ${lang} covering movie genre, story theme, recap/dub search phrases, and specific plot hooks.`,
    '',
    `Video Script & Visual Context JSON:\n${JSON.stringify(compactContext)}`,
  ]
    .filter(Boolean)
    .join('\n');

  const parsed = await withApiKeyFallback(async ({ ai, hasNextKey }) => {
    const response = await withModelFallback(
      ANALYSIS_MODELS,
      (model) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            systemInstruction: `You are a viral film-recap & video SEO strategist. Every single output field (title, shortDescription, hashtags, tags) MUST strictly be written in ${lang}. Return strictly valid JSON matching the schema.`,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                shortDescription: { type: Type.STRING },
                hashtags: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
                tags: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
              },
              required: ['title', 'shortDescription', 'hashtags', 'tags'],
            },
          },
        }),
      hasNextKey
    );

    return JSON.parse((response.text ?? '{}').trim());
  });

  return {
    title: String(parsed.title || params.title || 'Untitled Video Recap').trim(),
    shortDescription: String(parsed.shortDescription || params.synopsis || '').trim(),
    hashtags: normalizeHashtags(parsed.hashtags),
    tags: normalizeTags(parsed.tags),
  };
}

async function analyzeClipWithGemini(params: {
  clipPath: string;
  mimeType: string;
  durationHint: number;
  targetLanguage: string;
  recapTone: string;
  narrationDepth: string;
  maxGapPasses: number;
  includeMetadata: boolean;
  chunkContext?: {
    partIndex: number;
    totalParts: number;
    globalStartSec: number;
    globalEndSec: number;
    totalVideoDuration: number;
    previousSummary: string;
    existingCharacters: NormalizedCharacter[];
  };
}): Promise<{
  title: string;
  shortDescription: string;
  hashtags: string[];
  tags: string[];
  detectedSourceLanguage: string;
  synopsis: string;
  videoDurationSeconds: number;
  characters: NormalizedCharacter[];
  segments: NormalizedSegment[];
}> {
  const {
    clipPath,
    mimeType,
    durationHint,
    targetLanguage,
    recapTone,
    narrationDepth,
    maxGapPasses,
    includeMetadata,
    chunkContext,
  } = params;

  return withApiKeyFallback(async ({ ai, hasNextKey }) => {
    let remoteFileName: string | undefined;

    try {
      const uploaded = await withRetry(
        () =>
          ai.files.upload({
            file: clipPath,
            config: { mimeType },
          }),
        4
      );

      if (!uploaded.name) {
        throw new Error('Failed to register uploaded video with Gemini Files API.');
      }
      remoteFileName = uploaded.name;

      let activeFile = uploaded;
      const pollStart = Date.now();
      while (activeFile.state === 'PROCESSING') {
        if (Date.now() - pollStart > 300_000) {
          throw new Error('Video processing timed out while Gemini prepared the clip.');
        }
        await new Promise((r) => setTimeout(r, 2000));
        activeFile = await withRetry(
          () => ai.files.get({ name: remoteFileName! }),
          4
        );
      }

      if (activeFile.state === 'FAILED' || !activeFile.uri) {
        throw new Error('Gemini could not process this video clip format.');
      }

      const isDialogueOnly = recapTone === 'dialogue-only';
      const durationNote =
        Number.isFinite(durationHint) && durationHint > 0
          ? `This clip total duration is ${durationHint.toFixed(1)} seconds (use timestamps strictly between 0.0s and ${durationHint.toFixed(1)}s relative to the start of THIS clip).`
          : 'Analyze the clip continuously from 0.0 seconds through the very final second.';

      const chunkHeader = chunkContext
        ? [
            `MOVIE PART CONTEXT: This clip is Part ${chunkContext.partIndex + 1} of ${chunkContext.totalParts}, spanning ${formatHhMmSs(chunkContext.globalStartSec)} to ${formatHhMmSs(chunkContext.globalEndSec)} of a ${formatHhMmSs(chunkContext.totalVideoDuration)} full video.`,
            chunkContext.previousSummary
              ? `Story so far before this part: ${chunkContext.previousSummary}`
              : '',
            chunkContext.existingCharacters.length > 0
              ? `Known characters (keep these exact names & genders consistent when they appear): ${chunkContext.existingCharacters.map((c) => `${c.name} (${c.gender})`).join(', ')}`
              : '',
          ]
            .filter(Boolean)
            .join('\n')
        : '';

      const metadataRule = includeMetadata
        ? buildStrictMetadataDirective(targetLanguage)
        : `Note: Write title & synopsis concisely in ${targetLanguage}.`;

      const prompt = isDialogueOnly
        ? [
            `Transcribe and translate ONLY the actual words spoken by people/characters in this video clip from 0.0s until the very end.`,
            chunkHeader,
            durationNote,
            `Target dubbing language: ${targetLanguage}.`,
            `Directive: ${getToneDirective(recapTone)}`,
            '',
            'Strict Pure-Dialogue Dubbing Rules:',
            '1. ZERO NARRATION / NO STORYTELLING: Do NOT generate ANY "narration" or "Narrator" segments. Do NOT narrate silent visual actions, movements, objects, or scenery. Leave genuinely silent/music-only scenes empty.',
            '2. CAPTURE ALL HUMAN SPEECH: Create a segment for EVERY audible spoken line—including casual conversation, soft/quiet voices, short replies, off-screen speakers, or rapid back-and-forth turns. Do NOT skip dialogue pockets in the middle or end of the clip.',
            '3. Character Identification: Every segment MUST have segmentType "dialogue", a consistent speakerName (e.g. "Man 1", "Woman 1", or character name), and accurate speakerGender ("Male" or "Female").',
            `4. Exact Audio-Visual Speech Sync: Anchor startTime and endTime to the exact second the speaker starts and stops talking inside THIS clip (0.0s to ${durationHint > 0 ? durationHint.toFixed(1) : 'end'}). Translate what they actually say naturally into ${targetLanguage} inside translatedText.`,
            '5. Context Fields: In originalDialogue, put the exact transcribed speech heard in the video. In sceneVisual, briefly note who is speaking.',
            '6. Expressive Direction: Provide a specific emotionStyle matching the speaker’s real vocal tone.',
            `7. ${metadataRule}`,
          ]
            .filter(Boolean)
            .join('\n')
        : [
            `Analyze this video exhaustively frame-by-frame and audio-by-audio from 0.0s ALL THE WAY until the very final second of this clip.`,
            chunkHeader,
            durationNote,
            `Target narration & dialogue language: ${targetLanguage}.`,
            `Recap & dubbing directive: ${getToneDirective(recapTone)}`,
            '',
            getDepthDirective(narrationDepth, durationHint),
            '',
            'Rules for a clear, well-paced, synchronized timeline script:',
            '1. Full Start-to-Finish Coverage & Comfortable Pauses: Cover the clip from 0.0s through the final scene (' + (durationHint > 0 ? `${durationHint.toFixed(1)}s` : 'end of clip') + ') with non-overlapping startTime and endTime. Give every scene enough duration for its TTS to finish cleanly BEFORE the pause to the next scene, and leave comfortable silent pauses of 1.5s–4.5s between scenes (strictly <= 6.0s max).',
            '2. Character Actions & Objects/Items on Screen: In narration segments, clearly describe BOTH what the characters are doing (movement, gaze, facial expression, reaction) AND key objects/items/props visible on screen without overcrowding the spoken sentence.',
            '3. Narrator Role ("narration"): Use segmentType "narration" for storytelling, action/object description, and smooth transitions before/after dialogue. For ALL "narration" segments, speakerName MUST be "Narrator" and speakerGender MUST be "Male".',
            `4. Seamless Story Continuity: Write the narration as a smooth, engaging story—NOT robotic bullet labels. Connect beats naturally in ${targetLanguage}.`,
            '5. Character Dialogue ("dialogue"): Use segmentType "dialogue" when characters speak key on-screen lines with consistent speakerName and accurate speakerGender ("Male" or "Female").',
            `6. Unhurried Spoken Pacing & A/V Sync: Anchor startTime and endTime to the visual beat inside [0.0s, ${durationHint > 0 ? `${durationHint.toFixed(1)}s` : 'end'}]. Keep translatedText concise (~1.6–1.9 words/sec or equivalent relaxed spoken length in ${targetLanguage}) with ~20% timing margin inside (endTime - startTime).`,
            '7. Rich Visual & Source Context: In sceneVisual, list the characters, actions, objects/props, and setting. In originalDialogue, transcribe or summarize the spoken foreign-language audio (or "[Visual Action — silent beat]" if silent).',
            '8. Expressive Direction: Provide a specific emotionStyle to guide Text-to-Speech delivery.',
            `9. ${metadataRule}`,
          ]
            .filter(Boolean)
            .join('\n');

      const response = await withModelFallback(
        ANALYSIS_MODELS,
        (model) =>
          ai.models.generateContent({
            model,
            contents: [
              createPartFromUri(activeFile.uri!, activeFile.mimeType || mimeType),
              { text: prompt },
            ],
            config: {
              maxOutputTokens: 65536,
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              systemInstruction: isDialogueOnly
                ? `You are an expert audiovisual speech translator and multi-speaker dubbing director. Output ONLY spoken dialogue segments (segmentType: "dialogue") translating real human/character speech into ${targetLanguage}. Never skip spoken dialogue in the second half or final minutes of the clip. Write all metadata strictly in ${targetLanguage}. Output strictly valid JSON matching the requested schema.`
                : `You are an expert film recap storyteller, multimodal video analyst, and dubbing director. Narrate and write all metadata (title, synopsis, shortDescription, hashtags, tags) strictly in ${targetLanguage}. Output strictly valid JSON matching the requested schema.`,
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  title: {
                    type: Type.STRING,
                    description: `Catchy, high-CTR movie/recap hook title written strictly in ${targetLanguage}.`,
                  },
                  shortDescription: {
                    type: Type.STRING,
                    description: `Engaging 2-4 sentence social/YouTube short description written strictly in ${targetLanguage}.`,
                  },
                  hashtags: {
                    type: Type.ARRAY,
                    description: `10-14 hashtags starting with # written strictly in ${targetLanguage} (no spaces inside each hashtag).`,
                    items: { type: Type.STRING },
                  },
                  tags: {
                    type: Type.ARRAY,
                    description: `12-18 popular searchable SEO keyword tags (without #) written strictly in ${targetLanguage}.`,
                    items: { type: Type.STRING },
                  },
                  detectedSourceLanguage: {
                    type: Type.STRING,
                    description: 'Primary spoken or visual language detected in the source video.',
                  },
                  synopsis: {
                    type: Type.STRING,
                    description: `Concise 1-2 sentence summary in ${targetLanguage}.`,
                  },
                  videoDurationSeconds: {
                    type: Type.NUMBER,
                    description: 'Estimated total clip duration in seconds.',
                  },
                  characters: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        name: { type: Type.STRING },
                        gender: { type: Type.STRING },
                        description: { type: Type.STRING },
                      },
                      required: ['name', 'gender', 'description'],
                    },
                  },
                  segments: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        startTime: { type: Type.NUMBER },
                        endTime: { type: Type.NUMBER },
                        segmentType: { type: Type.STRING },
                        speakerName: { type: Type.STRING },
                        speakerGender: { type: Type.STRING },
                        sceneVisual: { type: Type.STRING },
                        originalDialogue: { type: Type.STRING },
                        translatedText: { type: Type.STRING },
                        emotionStyle: { type: Type.STRING },
                      },
                      required: [
                        'startTime',
                        'endTime',
                        'segmentType',
                        'speakerName',
                        'speakerGender',
                        'sceneVisual',
                        'originalDialogue',
                        'translatedText',
                        'emotionStyle',
                      ],
                    },
                  },
                },
                required: [
                  'title',
                  'shortDescription',
                  'hashtags',
                  'tags',
                  'detectedSourceLanguage',
                  'synopsis',
                  'videoDurationSeconds',
                  'characters',
                  'segments',
                ],
              },
            },
          }),
        hasNextKey
      );

      const rawText = (response.text ?? '{}').trim();
      const parsed = JSON.parse(rawText);

      const effectiveDuration =
        durationHint > 0 ? durationHint : Number(parsed.videoDurationSeconds || 0);
      const rawChars: unknown[] = Array.isArray(parsed.characters) ? parsed.characters : [];
      const collectedSegments: unknown[] = Array.isArray(parsed.segments) ? [...parsed.segments] : [];

      let normalized = normalizeCharactersAndSegments(
        rawChars,
        collectedSegments,
        effectiveDuration,
        chunkContext?.existingCharacters,
        isDialogueOnly
      );

      if (maxGapPasses > 0 && effectiveDuration > 0) {
        const minGapThreshold = isDialogueOnly ? 6.5 : 6.0;
        const minTailThreshold = isDialogueOnly ? 5.0 : 5.5;

        const findLargeGaps = (segs: NormalizedSegment[], totalDur: number) => {
          const gaps: { from: number; to: number }[] = [];
          if (segs.length === 0) {
            if (totalDur > minTailThreshold) gaps.push({ from: 0, to: totalDur });
            return gaps;
          }
          if (segs[0].startTime > minGapThreshold) {
            gaps.push({ from: 0, to: segs[0].startTime });
          }
          for (let i = 1; i < segs.length; i++) {
            const gap = segs[i].startTime - segs[i - 1].endTime;
            if (gap > minGapThreshold) {
              gaps.push({ from: segs[i - 1].endTime, to: segs[i].startTime });
            }
          }
          const lastEnd = segs[segs.length - 1].endTime;
          if (totalDur > 0 && totalDur - lastEnd > minTailThreshold) {
            gaps.push({ from: lastEnd, to: totalDur });
          }
          return gaps;
        };

        for (let pass = 0; pass < maxGapPasses; pass++) {
          const gaps = findLargeGaps(normalized.segments, effectiveDuration);
          if (gaps.length === 0) break;

          const gapSummary = gaps
            .slice(0, 14)
            .map((g) => `${g.from.toFixed(2)}s to ${g.to.toFixed(2)}s`)
            .join(', ');
          const lastSeg = normalized.segments[normalized.segments.length - 1];

          const continuationPrompt = isDialogueOnly
            ? [
                `The Pure-Dialogue transcript currently has empty time windows with NO segments: ${gapSummary}.`,
                `Listen carefully to the audio track inside ONLY these time windows (${gapSummary}) and check if any characters/people speak audible dialogue that was missed (especially near the end up to ${effectiveDuration.toFixed(2)}s).`,
                `Target dubbing language: ${targetLanguage}.`,
                'Rules:',
                '1. Output ONLY segmentType "dialogue" for actual spoken human/character speech heard inside those windows.',
                '2. ZERO NARRATION: Do NOT invent narration or describe silent actions. If a time window is genuinely silent or music-only with zero spoken words, return no segments for that window.',
                `3. Anchor startTime and endTime strictly inside the missed windows and translate naturally into ${targetLanguage}.`,
                '4. Keep existing character names/genders consistent where recognizable.',
              ].join('\n')
            : [
                `The clip timeline currently has un-narrated gaps exceeding the 6-second scene-to-scene delay limit or stopped before the end (${effectiveDuration.toFixed(2)}s).`,
                `Analyze and narrate specifically these missing time windows: ${gapSummary}.`,
                `Target narration & dialogue language: ${targetLanguage}.`,
                `Recap & dubbing directive: ${getToneDirective(recapTone)}`,
                lastSeg
                  ? `Keep the storytelling style and continuity consistent with existing beats (e.g. "${lastSeg.translatedText}").`
                  : '',
                'Rules:',
                '1. Generate chronological, non-overlapping scenes inside the missing windows above so that NO gap/delay exceeds 6.0 seconds, while keeping comfortable 1.5s–4.5s silent pauses between scenes.',
                '2. Give each scene enough duration so its TTS finishes calmly and completely before any inter-scene delay.',
                '3. Keep segmentType "narration" strictly speakerName "Narrator" (Male) and use "dialogue" for spoken character lines.',
                `4. Keep translatedText concise (~1.6–1.9 words/sec or equivalent relaxed spoken length in ${targetLanguage}).`,
              ]
                .filter(Boolean)
                .join('\n');

          try {
            const contResponse = await withModelFallback(
              ANALYSIS_MODELS,
              (model) =>
                ai.models.generateContent({
                  model,
                  contents: [
                    createPartFromUri(activeFile.uri!, activeFile.mimeType || mimeType),
                    { text: continuationPrompt },
                  ],
                  config: {
                    maxOutputTokens: 65536,
                    thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
                    systemInstruction: isDialogueOnly
                      ? `You are an expert audiovisual speech translator. Recover any missed spoken dialogue inside the specified time windows in ${targetLanguage}. Output ONLY real spoken dialogue (never narration) in valid JSON.`
                      : `You are an expert film recap storyteller and multimodal video analyst. Continue the synchronized timeline in ${targetLanguage}. Output strictly valid JSON matching the schema.`,
                    responseMimeType: 'application/json',
                    responseSchema: {
                      type: Type.OBJECT,
                      properties: {
                        characters: {
                          type: Type.ARRAY,
                          items: {
                            type: Type.OBJECT,
                            properties: {
                              name: { type: Type.STRING },
                              gender: { type: Type.STRING },
                              description: { type: Type.STRING },
                            },
                            required: ['name', 'gender', 'description'],
                          },
                        },
                        segments: {
                          type: Type.ARRAY,
                          items: {
                            type: Type.OBJECT,
                            properties: {
                              startTime: { type: Type.NUMBER },
                              endTime: { type: Type.NUMBER },
                              segmentType: { type: Type.STRING },
                              speakerName: { type: Type.STRING },
                              speakerGender: { type: Type.STRING },
                              sceneVisual: { type: Type.STRING },
                              originalDialogue: { type: Type.STRING },
                              translatedText: { type: Type.STRING },
                              emotionStyle: { type: Type.STRING },
                            },
                            required: [
                              'startTime',
                              'endTime',
                              'segmentType',
                              'speakerName',
                              'speakerGender',
                              'sceneVisual',
                              'originalDialogue',
                              'translatedText',
                              'emotionStyle',
                            ],
                          },
                        },
                      },
                      required: ['segments'],
                    },
                  },
                }),
              hasNextKey
            );

            const contParsed = JSON.parse((contResponse.text ?? '{}').trim());
            const contChars = Array.isArray(contParsed.characters) ? contParsed.characters : [];
            const contSegs = Array.isArray(contParsed.segments) ? contParsed.segments : [];
            if (contSegs.length === 0) break;

            rawChars.push(...contChars);
            collectedSegments.push(...contSegs);
            normalized = normalizeCharactersAndSegments(
              rawChars,
              collectedSegments,
              effectiveDuration,
              chunkContext?.existingCharacters,
              isDialogueOnly
            );
          } catch (gapErr) {
            console.warn(
              'Optional gap-check pass skipped due to upstream error:',
              gapErr instanceof Error ? gapErr.message : gapErr
            );
            break;
          }
        }
      }

      return {
        title: String(parsed.title || 'Untitled Video Recap'),
        shortDescription: String(parsed.shortDescription || parsed.synopsis || ''),
        hashtags: normalizeHashtags(parsed.hashtags),
        tags: normalizeTags(parsed.tags),
        detectedSourceLanguage: String(parsed.detectedSourceLanguage || 'Foreign Language'),
        synopsis: String(parsed.synopsis || ''),
        videoDurationSeconds: effectiveDuration,
        characters: normalized.characters,
        segments: normalized.segments,
      };
    } finally {
      if (remoteFileName) {
        try {
          await ai.files.delete({ name: remoteFileName });
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }).then(async (baseResult) => {
    if (
      params.maxGapPasses <= 0 ||
      !baseResult.videoDurationSeconds ||
      baseResult.videoDurationSeconds <= 10 ||
      !fs.existsSync(params.clipPath)
    ) {
      return baseResult;
    }

    const isDialogue = params.recapTone === 'dialogue-only';
    const remainingGaps = findTimelineEmptyGaps(
      baseResult.segments,
      baseResult.videoDurationSeconds,
      isDialogue ? 7.5 : 8.0,
      isDialogue ? 6.0 : 7.0
    ).slice(0, 6);

    if (remainingGaps.length === 0) {
      return baseResult;
    }

    try {
      const ffmpegBin = await ensureFfmpegBinary();
      const probe = await probeMediaFile(ffmpegBin, params.clipPath);
      const mergedChars = [...baseResult.characters];
      const combinedSegs = [...baseResult.segments];

      for (let gIdx = 0; gIdx < remainingGaps.length; gIdx++) {
        const gap = remainingGaps[gIdx];
        const paddedStart = Math.max(0, Number((gap.from - 1.5).toFixed(3)));
        const paddedEnd = Math.min(
          baseResult.videoDurationSeconds,
          Number((gap.to + 1.5).toFixed(3))
        );
        const gapClipDur = Math.max(1, Number((paddedEnd - paddedStart).toFixed(3)));
        const gapClipPath = path.join(
          UPLOAD_DIR,
          `chunk-gap-${crypto.randomUUID().slice(0, 8)}.mp4`
        );

        try {
          await extractGapRecoveryClip(
            ffmpegBin,
            params.clipPath,
            paddedStart,
            gapClipDur,
            probe.hasAudio,
            gapClipPath
          );

          const recovered = await analyzeGapClipWithGemini({
            clipPath: gapClipPath,
            mimeType: 'video/mp4',
            clipDuration: gapClipDur,
            targetFocusStart: Number((gap.from - paddedStart).toFixed(2)),
            targetFocusEnd: Number((gap.to - paddedStart).toFixed(2)),
            targetLanguage: params.targetLanguage,
            recapTone: params.recapTone,
            narrationDepth: params.narrationDepth,
            existingCharacters: mergedChars,
          });

          const existingNames = new Set(mergedChars.map((c) => c.name.toLowerCase()));
          for (const ch of recovered.characters) {
            if (!existingNames.has(ch.name.toLowerCase())) {
              existingNames.add(ch.name.toLowerCase());
              mergedChars.push(ch);
            }
          }

          const safeMin = gap.from > 0 ? gap.from + 0.05 : 0;
          const safeMax =
            gap.to < baseResult.videoDurationSeconds ? gap.to - 0.05 : baseResult.videoDurationSeconds;

          for (const seg of recovered.segments) {
            const globalStart = seg.startTime + paddedStart;
            const globalEnd = seg.endTime + paddedStart;
            const mid = (globalStart + globalEnd) / 2;
            if (mid < gap.from - 0.15 || mid > gap.to + 0.15) continue;
            const clampedStart = Number(
              Math.max(safeMin, Math.min(safeMax - 0.45, globalStart)).toFixed(2)
            );
            const clampedEnd = Number(
              Math.min(safeMax, Math.max(clampedStart + 0.45, globalEnd)).toFixed(2)
            );
            if (clampedEnd - clampedStart < 0.4) continue;
            combinedSegs.push({
              ...seg,
              id: `auto-gap-${gIdx + 1}-${crypto.randomUUID().slice(0, 6)}`,
              startTime: clampedStart,
              endTime: clampedEnd,
            });
          }
        } catch (cutGapErr) {
          console.warn(
            'Zoomed gap pass skipped:',
            cutGapErr instanceof Error ? cutGapErr.message : cutGapErr
          );
        } finally {
          fs.unlink(gapClipPath, () => {});
        }
      }

      const renormalized = normalizeCharactersAndSegments(
        [],
        combinedSegs,
        baseResult.videoDurationSeconds,
        mergedChars,
        isDialogue
      );

      return {
        ...baseResult,
        characters: renormalized.characters,
        segments: renormalized.segments,
      };
    } catch {
      return baseResult;
    }
  });
}

async function runAnalysisJob(
  jobId: string,
  videoRec: UploadedVideoRecord,
  options: {
    targetLanguage: string;
    recapTone: string;
    narrationDepth: string;
    durationHint: number;
    resume?: boolean;
  }
): Promise<void> {
  const job = analysisJobs.get(jobId);
  if (!job) return;

  const isDialogueOnly = options.recapTone === 'dialogue-only';
  const checkpointKey = buildCheckpointKey({
    filename: videoRec.filename,
    totalSize: videoRec.totalSize,
    targetLanguage: options.targetLanguage,
    recapTone: options.recapTone,
    narrationDepth: options.narrationDepth,
  });

  if (options.resume === false) {
    deleteAnalysisCheckpoint(checkpointKey);
  }

  let checkpointState: {
    activeChunkIndex: number;
    totalChunks: number;
    effectiveTotal: number;
    mergedCharacters: NormalizedCharacter[];
    allSegments: NormalizedSegment[];
    detectedSourceLanguage: string;
    partSynopses: string[];
  } | null = null;

  const buildPartialAnalysis = (
    effectiveTotal: number,
    mergedCharacters: NormalizedCharacter[],
    allSegments: NormalizedSegment[],
    detectedSourceLanguage: string,
    partSynopses: string[]
  ) => {
    const normalizedPartial = normalizeCharactersAndSegments(
      [],
      allSegments,
      effectiveTotal,
      mergedCharacters,
      isDialogueOnly
    );
    return {
      title: videoRec.filename.replace(/\.[^.]+$/, '') || 'Untitled Video',
      shortDescription: partSynopses[0] || '',
      hashtags: [],
      tags: [],
      detectedSourceLanguage,
      synopsis: partSynopses.slice(0, 3).join(' '),
      videoDurationSeconds: effectiveTotal,
      characters: normalizedPartial.characters,
      segments: normalizedPartial.segments,
      serverVideoId: videoRec.id,
    };
  };

  try {
    job.status = 'running';
    job.progressPct = 3;
    job.statusMessage = 'Inspecting video stream and duration...';

    const ffmpegBin = await ensureFfmpegBinary();
    const probe =
      videoRec.durationSeconds > 0
        ? {
            durationSeconds: videoRec.durationSeconds,
            width: videoRec.width,
            height: videoRec.height,
            hasAudio: videoRec.hasAudio,
          }
        : await probeMediaFile(ffmpegBin, videoRec.filePath);

    const totalDuration =
      probe.durationSeconds > 0 ? probe.durationSeconds : Math.max(0, options.durationHint);

    // Single-pass direct upload for <= 6 minutes & <= 180 MB; 4-5 min chunks for longer videos so dense dialogue never truncates
    const shouldChunk = totalDuration > 360 || videoRec.totalSize > 180 * 1024 * 1024;

    if (!shouldChunk) {
      job.progressPct = 20;
      job.statusMessage = 'Uploading video to Gemini multimodal analyzer...';
      const result = await analyzeClipWithGemini({
        clipPath: videoRec.filePath,
        mimeType: videoRec.mimeType,
        durationHint: totalDuration,
        targetLanguage: options.targetLanguage,
        recapTone: options.recapTone,
        narrationDepth: options.narrationDepth,
        maxGapPasses: isDialogueOnly ? 1 : 2,
        includeMetadata: true,
      });

      job.status = 'completed';
      job.progressPct = 100;
      job.segmentsCount = result.segments.length;
      job.statusMessage = 'Analysis complete.';
      job.result = {
        ...result,
        serverVideoId: videoRec.id,
      };
      return;
    }

    // Long movie (> 6 min, 34m, 2h+): split into 2-minute (dialogue-only) or 5-minute (recap) chunks sequentially
    const chunkSeconds = isDialogueOnly ? 120 : 300;
    const effectiveTotal = totalDuration > 0 ? totalDuration : chunkSeconds;
    const totalChunks = Math.max(1, Math.ceil(effectiveTotal / chunkSeconds));

    if (options.resume === false) {
      deleteAnalysisCheckpoint(checkpointKey);
    }
    const savedCp = options.resume !== false ? loadAnalysisCheckpoint(checkpointKey) : null;
    const canResume =
      Boolean(savedCp) &&
      savedCp!.totalChunks === totalChunks &&
      savedCp!.nextChunkIndex > 0 &&
      savedCp!.nextChunkIndex <= totalChunks;

    const startChunkIndex = canResume ? savedCp!.nextChunkIndex : 0;
    const mergedCharacters: NormalizedCharacter[] = canResume ? [...savedCp!.mergedCharacters] : [];
    const allSegments: NormalizedSegment[] = canResume ? [...savedCp!.allSegments] : [];
    let detectedSourceLanguage = canResume ? savedCp!.detectedSourceLanguage : 'Foreign Language';
    const partSynopses: string[] = canResume ? [...savedCp!.partSynopses] : [];

    checkpointState = {
      activeChunkIndex: startChunkIndex,
      totalChunks,
      effectiveTotal,
      mergedCharacters,
      allSegments,
      detectedSourceLanguage,
      partSynopses,
    };

    if (canResume) {
      job.segmentsCount = allSegments.length;
      job.progressPct = Math.max(5, Math.min(90, Math.round((startChunkIndex / totalChunks) * 85) + 5));
      job.statusMessage =
        startChunkIndex >= totalChunks
          ? `Resuming final metadata step (${allSegments.length} scenes restored)...`
          : `Resuming from part ${startChunkIndex + 1}/${totalChunks} (${allSegments.length} scenes restored)...`;
    }

    const pauseJobAtIndex = (nextIdx: number, reasonError?: string) => {
      const pct = Math.max(5, Math.min(90, Math.round((nextIdx / totalChunks) * 85) + 5));
      saveAnalysisCheckpoint(checkpointKey, {
        nextChunkIndex: nextIdx,
        totalChunks,
        effectiveTotal,
        isDialogueOnly,
        targetLanguage: options.targetLanguage,
        mergedCharacters: [...mergedCharacters],
        allSegments: [...allSegments],
        detectedSourceLanguage,
        partSynopses: [...partSynopses],
        updatedAt: Date.now(),
      });
      job.status = 'paused';
      job.progressPct = pct;
      job.segmentsCount = allSegments.length;
      job.error = reasonError;
      job.resumeInfo = {
        completedParts: nextIdx,
        totalParts: totalChunks,
        nextPart: Math.min(totalChunks, nextIdx + 1),
        progressPct: pct,
        segmentsCount: allSegments.length,
      };
      job.partialResult = buildPartialAnalysis(
        effectiveTotal,
        mergedCharacters,
        allSegments,
        detectedSourceLanguage,
        partSynopses
      );
      job.statusMessage =
        nextIdx >= totalChunks
          ? `Paused before final metadata (${allSegments.length} scenes saved). Click Continue to finish.`
          : `Paused at part ${nextIdx + 1}/${totalChunks} (${allSegments.length} scenes saved). Click Continue to resume.`;
    };

    for (let i = startChunkIndex; i < totalChunks; i++) {
      checkpointState.activeChunkIndex = i;
      if (job.pauseRequested) {
        pauseJobAtIndex(i);
        return;
      }

      const chunkStart = i * chunkSeconds;
      const chunkEnd = Math.min(effectiveTotal, (i + 1) * chunkSeconds);
      const chunkDur = Math.max(1, chunkEnd - chunkStart);
      const chunkPath = path.join(UPLOAD_DIR, `chunk-${jobId}-${i}.mp4`);

      job.progressPct = Math.max(5, Math.min(88, Math.round((i / totalChunks) * 85) + 5));
      job.statusMessage = `Preparing part ${i + 1}/${totalChunks} (${formatHhMmSs(chunkStart)} – ${formatHhMmSs(chunkEnd)})...`;

      try {
        if (i > startChunkIndex) {
          await new Promise((r) => setTimeout(r, 1200));
        }

        if (job.pauseRequested) {
          pauseJobAtIndex(i);
          return;
        }

        await extractAnalysisChunk(
          ffmpegBin,
          videoRec.filePath,
          chunkStart,
          chunkDur,
          probe.hasAudio,
          chunkPath,
          isDialogueOnly ? 1 : 2
        );

        job.statusMessage = `Analyzing part ${i + 1}/${totalChunks} (${formatHhMmSs(chunkStart)} – ${formatHhMmSs(chunkEnd)})...`;

        let chunkResult!: Awaited<ReturnType<typeof analyzeClipWithGemini>>;
        for (let busyAttempt = 1; busyAttempt <= 4; busyAttempt++) {
          if (job.pauseRequested) {
            pauseJobAtIndex(i);
            return;
          }
          try {
            chunkResult = await analyzeClipWithGemini({
              clipPath: chunkPath,
              mimeType: 'video/mp4',
              durationHint: chunkDur,
              targetLanguage: options.targetLanguage,
              recapTone: options.recapTone,
              narrationDepth: options.narrationDepth,
              maxGapPasses: 1,
              includeMetadata: false,
              chunkContext: {
                partIndex: i,
                totalParts: totalChunks,
                globalStartSec: chunkStart,
                globalEndSec: chunkEnd,
                totalVideoDuration: effectiveTotal,
                previousSummary: partSynopses.slice(-2).join(' '),
                existingCharacters: mergedCharacters,
              },
            });
            break;
          } catch (chunkErr) {
            if (!isTransientApiError(chunkErr) || busyAttempt === 4) {
              throw chunkErr;
            }
            const waitSec = busyAttempt * 8;
            job.statusMessage = `Connection/API hiccup on part ${i + 1}/${totalChunks} — auto-retrying in ${waitSec}s...`;
            await new Promise((r) => setTimeout(r, waitSec * 1000));
            job.statusMessage = `Retrying part ${i + 1}/${totalChunks} (${formatHhMmSs(chunkStart)} – ${formatHhMmSs(chunkEnd)})...`;
          }
        }

        if (i === 0 && chunkResult.detectedSourceLanguage) {
          detectedSourceLanguage = chunkResult.detectedSourceLanguage;
          checkpointState.detectedSourceLanguage = detectedSourceLanguage;
        }
        if (chunkResult.synopsis) {
          partSynopses.push(chunkResult.synopsis);
        }

        // Merge character cast without duplicates
        const existingNames = new Set(mergedCharacters.map((c) => c.name.toLowerCase()));
        for (const ch of chunkResult.characters) {
          if (!existingNames.has(ch.name.toLowerCase())) {
            existingNames.add(ch.name.toLowerCase());
            mergedCharacters.push(ch);
          }
        }

        // Shift segment timestamps into global movie timeline
        for (const seg of chunkResult.segments) {
          const shiftedStart = Number(Math.max(chunkStart, seg.startTime + chunkStart).toFixed(2));
          const shiftedEnd = Number(
            Math.min(effectiveTotal, Math.max(shiftedStart + 0.5, seg.endTime + chunkStart)).toFixed(2)
          );
          allSegments.push({
            ...seg,
            id: `p${i + 1}-${seg.id}`,
            startTime: shiftedStart,
            endTime: shiftedEnd,
          });
        }
        job.segmentsCount = allSegments.length;
        checkpointState.activeChunkIndex = i + 1;

        // Persist checkpoint to memory and disk after every completed part
        saveAnalysisCheckpoint(checkpointKey, {
          nextChunkIndex: i + 1,
          totalChunks,
          effectiveTotal,
          isDialogueOnly,
          targetLanguage: options.targetLanguage,
          mergedCharacters: [...mergedCharacters],
          allSegments: [...allSegments],
          detectedSourceLanguage,
          partSynopses: [...partSynopses],
          updatedAt: Date.now(),
        });

        if (job.pauseRequested) {
          pauseJobAtIndex(i + 1);
          return;
        }
      } finally {
        fs.unlink(chunkPath, () => {});
      }
    }

    const finalNormalized = normalizeCharactersAndSegments(
      [],
      allSegments,
      effectiveTotal,
      mergedCharacters,
      isDialogueOnly
    );

    job.progressPct = 92;
    job.statusMessage = `Generating Movie Title, Short Description, Hashtags & Tags in ${options.targetLanguage}...`;

    const overallSynopsis = partSynopses.slice(0, 3).join(' ');
    const metadata = await generateMetadataWithGemini({
      synopsis: overallSynopsis,
      detectedSourceLanguage,
      targetLanguage: options.targetLanguage,
      recapTone: options.recapTone,
      segments: finalNormalized.segments,
    });

    deleteAnalysisCheckpoint(checkpointKey);

    job.status = 'completed';
    job.progressPct = 100;
    job.segmentsCount = finalNormalized.segments.length;
    job.statusMessage = 'Full movie analysis complete.';
    job.result = {
      title: metadata.title,
      shortDescription: metadata.shortDescription,
      hashtags: metadata.hashtags,
      tags: metadata.tags,
      detectedSourceLanguage,
      synopsis: overallSynopsis || metadata.shortDescription,
      videoDurationSeconds: effectiveTotal,
      characters: finalNormalized.characters,
      segments: finalNormalized.segments,
      serverVideoId: videoRec.id,
    };
  } catch (err) {
    const errMsg = getErrorMessage(err).message;
    if (checkpointState && checkpointState.allSegments.length > 0) {
      const doneIdx = Math.max(0, Math.min(checkpointState.totalChunks, checkpointState.activeChunkIndex));
      const pct = Math.max(
        5,
        Math.min(90, Math.round((doneIdx / checkpointState.totalChunks) * 85) + 5)
      );
      saveAnalysisCheckpoint(checkpointKey, {
        nextChunkIndex: doneIdx,
        totalChunks: checkpointState.totalChunks,
        effectiveTotal: checkpointState.effectiveTotal,
        isDialogueOnly,
        targetLanguage: options.targetLanguage,
        mergedCharacters: [...checkpointState.mergedCharacters],
        allSegments: [...checkpointState.allSegments],
        detectedSourceLanguage: checkpointState.detectedSourceLanguage,
        partSynopses: [...checkpointState.partSynopses],
        updatedAt: Date.now(),
      });
      job.status = 'paused';
      job.progressPct = pct;
      job.segmentsCount = checkpointState.allSegments.length;
      job.error = errMsg;
      job.resumeInfo = {
        completedParts: doneIdx,
        totalParts: checkpointState.totalChunks,
        nextPart: Math.min(checkpointState.totalChunks, doneIdx + 1),
        progressPct: pct,
        segmentsCount: checkpointState.allSegments.length,
      };
      job.partialResult = buildPartialAnalysis(
        checkpointState.effectiveTotal,
        checkpointState.mergedCharacters,
        checkpointState.allSegments,
        checkpointState.detectedSourceLanguage,
        checkpointState.partSynopses
      );
      job.statusMessage = `Paused at part ${Math.min(checkpointState.totalChunks, doneIdx + 1)}/${checkpointState.totalChunks} (${checkpointState.allSegments.length} scenes saved). Click Continue to resume.`;
      return;
    }

    job.status = 'failed';
    job.error = errMsg;
    job.statusMessage = 'Analysis failed.';
  }
}

function findTimelineEmptyGaps(
  segments: { startTime: number; endTime: number }[],
  totalDuration: number,
  minGapSec = 4.0,
  minEdgeSec = 4.0
): { from: number; to: number }[] {
  const sorted = [...segments]
    .filter((s) => Number.isFinite(s.startTime) && Number.isFinite(s.endTime) && s.endTime > s.startTime)
    .sort((a, b) => a.startTime - b.startTime);

  const rawGaps: { from: number; to: number }[] = [];
  if (sorted.length === 0) {
    if (totalDuration >= minEdgeSec) {
      rawGaps.push({ from: 0, to: totalDuration });
    }
  } else {
    if (sorted[0].startTime >= minEdgeSec) {
      rawGaps.push({ from: 0, to: sorted[0].startTime });
    }
    let coveredEnd = sorted[0].endTime;
    for (let i = 1; i < sorted.length; i++) {
      const seg = sorted[i];
      if (seg.startTime - coveredEnd >= minGapSec) {
        rawGaps.push({ from: coveredEnd, to: seg.startTime });
      }
      if (seg.endTime > coveredEnd) {
        coveredEnd = seg.endTime;
      }
    }
    if (totalDuration > 0 && totalDuration - coveredEnd >= minEdgeSec) {
      rawGaps.push({ from: coveredEnd, to: totalDuration });
    }
  }

  // Split any huge empty gap (> 75s) into <= 60s focused windows for higher accuracy
  const windows: { from: number; to: number }[] = [];
  for (const g of rawGaps) {
    const span = g.to - g.from;
    if (span <= 75) {
      windows.push({ from: Number(g.from.toFixed(2)), to: Number(g.to.toFixed(2)) });
    } else {
      let cur = g.from;
      while (cur < g.to - 1.0) {
        const next = Math.min(g.to, cur + 60);
        if (next - cur >= minGapSec) {
          windows.push({ from: Number(cur.toFixed(2)), to: Number(next.toFixed(2)) });
        }
        cur = next;
      }
    }
  }
  return windows;
}

async function analyzeGapClipWithGemini(params: {
  clipPath: string;
  mimeType: string;
  clipDuration: number;
  targetFocusStart: number;
  targetFocusEnd: number;
  targetLanguage: string;
  recapTone: string;
  narrationDepth: string;
  existingCharacters: NormalizedCharacter[];
}): Promise<{ characters: NormalizedCharacter[]; segments: NormalizedSegment[] }> {
  const {
    clipPath,
    mimeType,
    clipDuration,
    targetFocusStart,
    targetFocusEnd,
    targetLanguage,
    recapTone,
    narrationDepth,
    existingCharacters,
  } = params;

  const isDialogueOnly = recapTone === 'dialogue-only';

  return withApiKeyFallback(async ({ ai, hasNextKey }) => {
    let remoteFileName: string | undefined;

    try {
      const uploaded = await withRetry(
        () =>
          ai.files.upload({
            file: clipPath,
            config: { mimeType },
          }),
        4
      );
      if (!uploaded.name) {
        throw new Error('Failed to register gap clip with Gemini Files API.');
      }
      remoteFileName = uploaded.name;

      let activeFile = uploaded;
      const pollStart = Date.now();
      while (activeFile.state === 'PROCESSING') {
        if (Date.now() - pollStart > 180_000) {
          throw new Error('Gap clip processing timed out.');
        }
        await new Promise((r) => setTimeout(r, 1500));
        activeFile = await withRetry(() => ai.files.get({ name: remoteFileName! }), 4);
      }

      if (activeFile.state === 'FAILED' || !activeFile.uri) {
        throw new Error('Gemini could not process the extracted gap clip.');
      }

      const knownCast =
        existingCharacters.length > 0
          ? `Known cast (reuse exact names & genders if matching): ${existingCharacters.map((c) => `${c.name} (${c.gender})`).join(', ')}`
          : '';

      const prompt = isDialogueOnly
        ? [
            `This short clip (${clipDuration.toFixed(2)}s total) contains an empty gap in our transcript between ${targetFocusStart.toFixed(2)}s and ${targetFocusEnd.toFixed(2)}s.`,
            `Listen VERY carefully to the audio track—especially between ${targetFocusStart.toFixed(2)}s and ${targetFocusEnd.toFixed(2)}s—and transcribe + translate EVERY spoken human word or sentence that was missed.`,
            knownCast,
            `Target dubbing language: ${targetLanguage}.`,
            'Strict Gap-Recovery Rules:',
            '1. CAPTURE ALL HUMAN SPEECH: Transcribe normal conversation, soft/quiet speech, short remarks, rapid replies, and off-screen/phone voices. Do NOT skip speech because it is brief or calm.',
            '2. ZERO NARRATION: Output ONLY segmentType "dialogue" for actual spoken words. If there is genuinely NO human voice (only silence, footsteps, or background music), return an empty segments array [].',
            `3. Exact Timestamps: Set startTime and endTime strictly inside [0.0s, ${clipDuration.toFixed(2)}s] matching when the voice actually speaks.`,
            `4. Natural Translation: Put original spoken words in originalDialogue and natural ${targetLanguage} dubbing text in translatedText.`,
          ]
            .filter(Boolean)
            .join('\n')
        : [
            `This short clip (${clipDuration.toFixed(2)}s total) corresponds to an empty un-narrated timeline gap between ${targetFocusStart.toFixed(2)}s and ${targetFocusEnd.toFixed(2)}s.`,
            `Analyze the scene and audio between ${targetFocusStart.toFixed(2)}s and ${targetFocusEnd.toFixed(2)}s and generate the missing synchronized segments.`,
            knownCast,
            `Target language: ${targetLanguage}.`,
            `Directive: ${getToneDirective(recapTone)}`,
            getDepthDirective(narrationDepth, Math.max(1, targetFocusEnd - targetFocusStart)),
            `Return non-overlapping segments strictly inside [${targetFocusStart.toFixed(2)}s, ${targetFocusEnd.toFixed(2)}s] with Speaker "Narrator" (Male) for narration or matching character names for spoken dialogue.`,
          ]
            .filter(Boolean)
            .join('\n');

      const response = await withModelFallback(
        ANALYSIS_MODELS,
        (model) =>
          ai.models.generateContent({
            model,
            contents: [
              createPartFromUri(activeFile.uri!, activeFile.mimeType || mimeType),
              { text: prompt },
            ],
            config: {
              maxOutputTokens: 16384,
              thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
              systemInstruction: isDialogueOnly
                ? `You are a precision speech-recovery translator. Detect EVERY spoken dialogue line in this short clip and translate into ${targetLanguage}. Never invent narration. Return strictly valid JSON.`
                : `You are an expert film recap storyteller and audiovisual translator. Fill the missing scene gap cleanly in ${targetLanguage}. Return strictly valid JSON.`,
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  characters: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        name: { type: Type.STRING },
                        gender: { type: Type.STRING },
                        description: { type: Type.STRING },
                      },
                      required: ['name', 'gender', 'description'],
                    },
                  },
                  segments: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        startTime: { type: Type.NUMBER },
                        endTime: { type: Type.NUMBER },
                        segmentType: { type: Type.STRING },
                        speakerName: { type: Type.STRING },
                        speakerGender: { type: Type.STRING },
                        sceneVisual: { type: Type.STRING },
                        originalDialogue: { type: Type.STRING },
                        translatedText: { type: Type.STRING },
                        emotionStyle: { type: Type.STRING },
                      },
                      required: [
                        'startTime',
                        'endTime',
                        'segmentType',
                        'speakerName',
                        'speakerGender',
                        'sceneVisual',
                        'originalDialogue',
                        'translatedText',
                        'emotionStyle',
                      ],
                    },
                  },
                },
                required: ['segments'],
              },
            },
          }),
        hasNextKey
      );

      const parsed = JSON.parse((response.text ?? '{}').trim());
      const rawChars: unknown[] = Array.isArray(parsed.characters) ? parsed.characters : [];
      const rawSegs: unknown[] = Array.isArray(parsed.segments) ? parsed.segments : [];
      return normalizeCharactersAndSegments(
        rawChars,
        rawSegs,
        clipDuration,
        existingCharacters,
        isDialogueOnly
      );
    } finally {
      if (remoteFileName) {
        try {
          await ai.files.delete({ name: remoteFileName });
        } catch {
          // ignore cleanup
        }
      }
    }
  });
}

async function runReanalyzeGapsJob(
  jobId: string,
  videoRec: UploadedVideoRecord,
  options: {
    targetLanguage: string;
    recapTone: string;
    narrationDepth: string;
    durationHint: number;
    existingCharacters: NormalizedCharacter[];
    existingSegments: NormalizedSegment[];
  }
): Promise<void> {
  const job = analysisJobs.get(jobId);
  if (!job) return;

  try {
    job.status = 'running';
    job.progressPct = 3;
    job.statusMessage = 'Scanning timeline for missing transcript gaps...';

    const ffmpegBin = await ensureFfmpegBinary();
    const probe =
      videoRec.durationSeconds > 0
        ? {
            durationSeconds: videoRec.durationSeconds,
            width: videoRec.width,
            height: videoRec.height,
            hasAudio: videoRec.hasAudio,
          }
        : await probeMediaFile(ffmpegBin, videoRec.filePath);

    const effectiveTotal =
      probe.durationSeconds > 0
        ? probe.durationSeconds
        : Math.max(
            options.durationHint,
            options.existingSegments.reduce((m, s) => Math.max(m, s.endTime), 0)
          );

    const gaps = findTimelineEmptyGaps(options.existingSegments, effectiveTotal, 4.0, 4.0);
    if (gaps.length === 0) {
      job.status = 'completed';
      job.progressPct = 100;
      job.segmentsCount = 0;
      job.statusMessage = 'No missing gaps >= 4s found in timeline.';
      job.result = {
        addedSegments: [],
        characters: options.existingCharacters,
        gapsChecked: 0,
        videoDurationSeconds: effectiveTotal,
      };
      return;
    }

    const mergedCharacters: NormalizedCharacter[] = [...options.existingCharacters];
    const addedSegments: NormalizedSegment[] = [];

    for (let i = 0; i < gaps.length; i++) {
      if (job.pauseRequested) {
        break;
      }

      const gap = gaps[i];
      const padBefore = 1.5;
      const padAfter = 1.5;
      const paddedStart = Math.max(0, Number((gap.from - padBefore).toFixed(3)));
      const paddedEnd = Math.min(effectiveTotal, Number((gap.to + padAfter).toFixed(3)));
      const clipDuration = Math.max(1, Number((paddedEnd - paddedStart).toFixed(3)));
      const targetFocusStart = Number((gap.from - paddedStart).toFixed(2));
      const targetFocusEnd = Number((gap.to - paddedStart).toFixed(2));
      const gapClipPath = path.join(UPLOAD_DIR, `gap-${jobId}-${i}.mp4`);

      job.progressPct = Math.max(8, Math.min(94, Math.round(((i + 0.15) / gaps.length) * 85) + 5));
      job.statusMessage = `Re-analyzing missing gap ${i + 1}/${gaps.length} (${formatHhMmSs(gap.from)} – ${formatHhMmSs(gap.to)})...`;

      try {
        await extractGapRecoveryClip(
          ffmpegBin,
          videoRec.filePath,
          paddedStart,
          clipDuration,
          probe.hasAudio,
          gapClipPath
        );

        let gapResult!: Awaited<ReturnType<typeof analyzeGapClipWithGemini>>;
        for (let attempt = 1; attempt <= 4; attempt++) {
          if (job.pauseRequested) break;
          try {
            gapResult = await analyzeGapClipWithGemini({
              clipPath: gapClipPath,
              mimeType: 'video/mp4',
              clipDuration,
              targetFocusStart,
              targetFocusEnd,
              targetLanguage: options.targetLanguage,
              recapTone: options.recapTone,
              narrationDepth: options.narrationDepth,
              existingCharacters: mergedCharacters,
            });
            break;
          } catch (attemptErr) {
            if (!isTransientApiError(attemptErr) || attempt === 4) {
              throw attemptErr;
            }
            const waitSec = attempt * 7;
            job.statusMessage = `Connection hiccup on gap ${i + 1}/${gaps.length} — retrying in ${waitSec}s...`;
            await new Promise((r) => setTimeout(r, waitSec * 1000));
          }
        }

        if (job.pauseRequested) break;

        const existingNames = new Set(mergedCharacters.map((c) => c.name.toLowerCase()));
        for (const ch of gapResult.characters) {
          if (!existingNames.has(ch.name.toLowerCase())) {
            existingNames.add(ch.name.toLowerCase());
            mergedCharacters.push(ch);
          }
        }

        const safeMinStart = gap.from > 0 ? gap.from + 0.05 : 0;
        const safeMaxEnd = gap.to < effectiveTotal ? gap.to - 0.05 : effectiveTotal;

        for (const seg of gapResult.segments) {
          const globalStart = seg.startTime + paddedStart;
          const globalEnd = seg.endTime + paddedStart;
          const mid = (globalStart + globalEnd) / 2;
          if (mid < gap.from - 0.15 || mid > gap.to + 0.15) {
            continue;
          }
          const clampedStart = Number(Math.max(safeMinStart, Math.min(safeMaxEnd - 0.45, globalStart)).toFixed(2));
          const clampedEnd = Number(
            Math.min(safeMaxEnd, Math.max(clampedStart + 0.45, globalEnd)).toFixed(2)
          );
          if (clampedEnd - clampedStart < 0.4) continue;

          addedSegments.push({
            ...seg,
            id: `gap-${i + 1}-${crypto.randomUUID().slice(0, 6)}`,
            startTime: clampedStart,
            endTime: clampedEnd,
          });
        }
        job.segmentsCount = addedSegments.length;
      } finally {
        fs.unlink(gapClipPath, () => {});
      }
    }

    job.status = 'completed';
    job.progressPct = 100;
    job.segmentsCount = addedSegments.length;
    job.statusMessage =
      addedSegments.length > 0
        ? `Recovered ${addedSegments.length} missing lines across ${gaps.length} empty gaps.`
        : `Checked ${gaps.length} empty gaps — no additional spoken lines detected.`;
    job.result = {
      addedSegments,
      characters: mergedCharacters,
      gapsChecked: gaps.length,
      videoDurationSeconds: effectiveTotal,
    };
  } catch (err) {
    job.status = 'failed';
    job.error = getErrorMessage(err).message;
    job.statusMessage = 'Gap re-analysis failed.';
  }
}

async function runExportJob(
  jobId: string,
  videoRec: UploadedVideoRecord | null,
  options: {
    format: 'mp4' | 'wav';
    videoDuration: number;
    segments: ServerExportSegment[];
    originalVolume: number;
    voiceoverVolume: number;
    subtitleScale: number;
    fileSlug: string;
  }
): Promise<void> {
  const job = exportJobs.get(jobId);
  if (!job) return;

  const masterWavPath = path.join(EXPORT_DIR, `${jobId}-voice.wav`);
  const assPath = path.join(EXPORT_DIR, `${jobId}-subs.ass`);
  const outputMp4Path = path.join(EXPORT_DIR, `${jobId}-final.mp4`);

  try {
    job.status = 'running';
    job.progressPct = 5;
    job.statusMessage = 'Mixing synchronized voiceover track on server...';

    const totalDur =
      videoRec && videoRec.durationSeconds > 0
        ? videoRec.durationSeconds
        : options.videoDuration;

    await buildServerMasterWavFile(
      masterWavPath,
      totalDur,
      options.segments,
      TTS_CACHE_DIR,
      (wavPct) => {
        if (options.format === 'wav') {
          job.progressPct = Math.max(5, Math.min(99, wavPct));
        } else {
          job.progressPct = Math.max(5, Math.min(25, 5 + Math.round(wavPct * 0.2)));
        }
      }
    );

    if (options.format === 'wav') {
      job.status = 'completed';
      job.progressPct = 100;
      job.statusMessage = 'Master WAV ready.';
      job.outputPath = masterWavPath;
      job.downloadName = `${options.fileSlug}-voiceover.wav`;
      return;
    }

    if (!videoRec || !fs.existsSync(videoRec.filePath)) {
      throw new Error('Source video is missing on server for MP4 export.');
    }

    job.progressPct = 28;
    job.statusMessage = 'Encoding H.264 MP4 with mixed audio and burned-in subtitles...';

    const ffmpegBin = await ensureFfmpegBinary();
    const { exportWidth, exportHeight } = generateAssSubtitleFile(
      assPath,
      videoRec.width,
      videoRec.height,
      options.segments,
      options.subtitleScale
    );

    await runServerMp4Export({
      ffmpegBin,
      sourceVideoPath: videoRec.filePath,
      masterVoiceWavPath: masterWavPath,
      assSubtitlePath: assPath,
      outputMp4Path,
      exportWidth,
      exportHeight,
      totalDurationSeconds: totalDur,
      hasSourceAudio: videoRec.hasAudio,
      originalVolume: options.originalVolume,
      voiceoverVolume: options.voiceoverVolume,
      onProgress: (encPct) => {
        job.progressPct = Math.max(28, Math.min(99, 28 + Math.round(encPct * 0.71)));
      },
    });

    fs.unlink(masterWavPath, () => {});
    fs.unlink(assPath, () => {});

    job.status = 'completed';
    job.progressPct = 100;
    job.statusMessage = 'Dubbed MP4 ready.';
    job.outputPath = outputMp4Path;
    job.downloadName = `${options.fileSlug}-dubbed.mp4`;
  } catch (err) {
    fs.unlink(masterWavPath, () => {});
    fs.unlink(assPath, () => {});
    fs.unlink(outputMp4Path, () => {});
    job.status = 'failed';
    job.error = err instanceof Error ? err.message : String(err);
    job.statusMessage = 'Export failed.';
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '50mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/gemini/status', (_req, res) => {
    const keys = parseGeminiApiKeys(process.env.GEMINI_API_KEY);
    syncGeminiTelemetryKeys(keys.length);
    res.json({
      totalKeys: keys.length,
      activeKeyNumber: geminiTelemetry.activeKeyNumber,
      keys: geminiTelemetry.keys,
      recentEvents: geminiTelemetry.recentEvents,
    });
  });

  // Chunked Video Upload (supports 2+ hour / multi-GB files cleanly)
  app.post('/api/upload/init', (req, res) => {
    try {
      const { filename, mimeType, totalSize } = req.body || {};
      const sizeNum = Number(totalSize || 0);
      if (sizeNum > 10 * 1024 * 1024 * 1024) {
        res.status(400).json({ error: 'Video file exceeds the 10 GB upload limit.' });
        return;
      }

      const safeName = typeof filename === 'string' && filename.trim() ? filename.trim() : 'video.mp4';
      const ext = path.extname(safeName).toLowerCase();
      const safeExt = EXTENSION_MIME_MAP[ext] ? ext : '.mp4';
      const resolvedMime =
        typeof mimeType === 'string' && ALLOWED_VIDEO_MIMES.has(mimeType)
          ? mimeType
          : EXTENSION_MIME_MAP[safeExt] || 'video/mp4';

      const id = crypto.randomUUID();
      const filePath = path.join(UPLOAD_DIR, `${id}${safeExt}`);
      fs.writeFileSync(filePath, Buffer.alloc(0));

      saveUploadedVideoRecord({
        id,
        filePath,
        filename: safeName,
        mimeType: resolvedMime,
        totalSize: sizeNum,
        uploadedBytes: 0,
        durationSeconds: 0,
        width: 1280,
        height: 720,
        hasAudio: true,
        createdAt: Date.now(),
      });

      res.json({ serverVideoId: id });
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  app.post(
    '/api/upload/chunk',
    express.raw({ type: 'application/octet-stream', limit: '24mb' }),
    async (req, res) => {
      try {
        const uploadId = String(req.query.uploadId || '').trim();
        const rec = getUploadedVideoRecord(uploadId);
        if (!rec) {
          res.status(404).json({ error: 'Upload session not found.' });
          return;
        }
        const chunkBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (chunkBuf.length === 0) {
          res.status(400).json({ error: 'Empty upload chunk.' });
          return;
        }
        await fs.promises.appendFile(rec.filePath, chunkBuf);
        rec.uploadedBytes += chunkBuf.length;
        res.json({ uploadedBytes: rec.uploadedBytes });
      } catch (err) {
        const { status, message } = getErrorMessage(err);
        res.status(status).json({ error: message });
      }
    }
  );

  app.post('/api/upload/complete', async (req, res) => {
    try {
      const { serverVideoId } = req.body || {};
      const rec = getUploadedVideoRecord(String(serverVideoId || '').trim());
      if (!rec) {
        res.status(404).json({ error: 'Uploaded video session not found.' });
        return;
      }

      let probe = {
        durationSeconds: 0,
        width: 1280,
        height: 720,
        hasAudio: true,
      };
      try {
        const ffmpegBin = await ensureFfmpegBinary();
        probe = await probeMediaFile(ffmpegBin, rec.filePath);
      } catch (probeErr) {
        console.warn('Upload media probe warning:', probeErr instanceof Error ? probeErr.message : probeErr);
      }
      const stat = fs.statSync(rec.filePath);
      rec.totalSize = stat.size;
      rec.durationSeconds = probe.durationSeconds;
      rec.width = probe.width;
      rec.height = probe.height;
      rec.hasAudio = probe.hasAudio;
      saveUploadedVideoRecord(rec);

      res.json({
        serverVideoId: rec.id,
        durationSeconds: probe.durationSeconds,
        width: probe.width,
        height: probe.height,
        hasAudio: probe.hasAudio,
      });
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  app.get('/api/analyze-checkpoint', (req, res) => {
    const filename = String(req.query.filename || '').trim();
    const totalSize = Number(req.query.totalSize || 0);
    const targetLanguage = String(req.query.targetLanguage || 'English').trim() || 'English';
    const recapTone = String(req.query.recapTone || 'movie-recap').trim() || 'movie-recap';
    const narrationDepth = String(req.query.narrationDepth || 'detailed').trim() || 'detailed';
    if (!filename || totalSize <= 0) {
      res.json({ hasCheckpoint: false });
      return;
    }
    const key = buildCheckpointKey({
      filename,
      totalSize,
      targetLanguage,
      recapTone,
      narrationDepth,
    });
    const cp = loadAnalysisCheckpoint(key);
    if (!cp || cp.allSegments.length === 0 || cp.nextChunkIndex <= 0) {
      res.json({ hasCheckpoint: false });
      return;
    }
    const pct = Math.max(5, Math.min(90, Math.round((cp.nextChunkIndex / cp.totalChunks) * 85) + 5));
    const normalizedPartial = normalizeCharactersAndSegments(
      [],
      cp.allSegments,
      cp.effectiveTotal,
      cp.mergedCharacters,
      cp.isDialogueOnly
    );
    res.json({
      hasCheckpoint: true,
      resumeInfo: {
        completedParts: cp.nextChunkIndex,
        totalParts: cp.totalChunks,
        nextPart: Math.min(cp.totalChunks, cp.nextChunkIndex + 1),
        progressPct: pct,
        segmentsCount: normalizedPartial.segments.length,
      },
      partialResult: {
        title: filename.replace(/\.[^.]+$/, '') || 'Untitled Video',
        shortDescription: cp.partSynopses[0] || '',
        hashtags: [],
        tags: [],
        detectedSourceLanguage: cp.detectedSourceLanguage,
        synopsis: cp.partSynopses.slice(0, 3).join(' '),
        videoDurationSeconds: cp.effectiveTotal,
        characters: normalizedPartial.characters,
        segments: normalizedPartial.segments,
      },
    });
  });

  // Background Video Analysis Job (short or 2h+ chunked)
  app.post('/api/analyze-jobs', (req, res) => {
    try {
      const {
        serverVideoId,
        targetLanguage,
        recapTone,
        narrationDepth,
        videoDuration,
        resume,
      } = req.body || {};

      const rec = getUploadedVideoRecord(String(serverVideoId || '').trim());
      if (!rec || !fs.existsSync(rec.filePath)) {
        res.status(404).json({ error: 'Uploaded video not found on server. Please re-upload.' });
        return;
      }

      const jobId = crypto.randomUUID();
      analysisJobs.set(jobId, {
        id: jobId,
        status: 'queued',
        progressPct: 1,
        statusMessage: 'Starting video analysis...',
        segmentsCount: 0,
        createdAt: Date.now(),
      });

      const opts = {
        targetLanguage:
          typeof targetLanguage === 'string' && targetLanguage.trim()
            ? targetLanguage.trim().slice(0, 60)
            : 'English',
        recapTone:
          typeof recapTone === 'string' && recapTone.trim()
            ? recapTone.trim().slice(0, 40)
            : 'movie-recap',
        narrationDepth:
          typeof narrationDepth === 'string' && narrationDepth.trim()
            ? narrationDepth.trim().slice(0, 30)
            : 'detailed',
        durationHint: Number(videoDuration || 0),
        resume: resume !== false,
      };

      void runAnalysisJob(jobId, rec, opts);
      res.json({ jobId });
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/analyze-jobs/:jobId/pause', (req, res) => {
    const job = analysisJobs.get(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Analysis job not found.' });
      return;
    }
    if (job.status === 'running' || job.status === 'queued') {
      job.pauseRequested = true;
      job.statusMessage = 'Pausing after current part completes...';
    }
    res.json({ ok: true, status: job.status });
  });

  app.post('/api/reanalyze-gaps-jobs', (req, res) => {
    try {
      const {
        serverVideoId,
        targetLanguage,
        recapTone,
        narrationDepth,
        videoDuration,
        existingCharacters,
        existingSegments,
      } = req.body || {};

      const rec = getUploadedVideoRecord(String(serverVideoId || '').trim());
      if (!rec || !fs.existsSync(rec.filePath)) {
        res.status(404).json({ error: 'Uploaded video not found on server.' });
        return;
      }

      const jobId = crypto.randomUUID();
      analysisJobs.set(jobId, {
        id: jobId,
        status: 'queued',
        progressPct: 1,
        statusMessage: 'Preparing gap-only re-analysis...',
        segmentsCount: 0,
        createdAt: Date.now(),
      });

      const opts = {
        targetLanguage:
          typeof targetLanguage === 'string' && targetLanguage.trim()
            ? targetLanguage.trim().slice(0, 60)
            : 'English',
        recapTone:
          typeof recapTone === 'string' && recapTone.trim()
            ? recapTone.trim().slice(0, 40)
            : 'movie-recap',
        narrationDepth:
          typeof narrationDepth === 'string' && narrationDepth.trim()
            ? narrationDepth.trim().slice(0, 30)
            : 'detailed',
        durationHint: Number(videoDuration || 0),
        existingCharacters: Array.isArray(existingCharacters) ? existingCharacters : [],
        existingSegments: Array.isArray(existingSegments) ? existingSegments : [],
      };

      void runReanalyzeGapsJob(jobId, rec, opts);
      res.json({ jobId });
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  app.get('/api/analyze-jobs/:jobId', (req, res) => {
    const job = analysisJobs.get(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Analysis job not found.' });
      return;
    }
    res.json(job);
  });

  app.post('/api/analyze-video', upload.single('video'), async (req, res) => {
    const uploadedFile = req.file;
    if (!uploadedFile) {
      res.status(400).json({ error: 'Please upload a video file.' });
      return;
    }

    const targetLanguage =
      typeof req.body?.targetLanguage === 'string' && req.body.targetLanguage.trim()
        ? req.body.targetLanguage.trim().slice(0, 60)
        : 'English';
    const recapTone =
      typeof req.body?.recapTone === 'string' && req.body.recapTone.trim()
        ? req.body.recapTone.trim().slice(0, 40)
        : 'movie-recap';
    const narrationDepth =
      typeof req.body?.narrationDepth === 'string' && req.body.narrationDepth.trim()
        ? req.body.narrationDepth.trim().slice(0, 30)
        : 'detailed';
    const durationHint = Number(req.body?.videoDuration || 0);

    const mimeType = resolveMimeType(uploadedFile);

    try {
      const resultPayload = await analyzeClipWithGemini({
        clipPath: uploadedFile.path,
        mimeType,
        durationHint,
        targetLanguage,
        recapTone,
        narrationDepth,
        maxGapPasses: 2,
        includeMetadata: true,
      });

      res.json(resultPayload);
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    } finally {
      fs.unlink(uploadedFile.path, () => {});
    }
  });

  app.post('/api/translate-script', async (req, res) => {
    try {
      const {
        title,
        synopsis,
        sourceLanguage,
        targetLanguage,
        recapTone,
        narrationDepth,
        segments,
      } = req.body || {};
      if (!Array.isArray(segments) || segments.length === 0) {
        res.status(400).json({ error: 'No script segments provided for translation.' });
        return;
      }
      if (typeof targetLanguage !== 'string' || !targetLanguage.trim()) {
        res.status(400).json({ error: 'Target language is required.' });
        return;
      }

      const lang = targetLanguage.trim().slice(0, 60);
      const isDialogueOnlyTranslate = String(recapTone || '') === 'dialogue-only';
      const batchSize = 60;
      const allTranslations: { id: string; translatedText: string; emotionStyle: string }[] = [];

      for (let i = 0; i < segments.length; i += batchSize) {
        const batch = segments.slice(i, i + batchSize);
        const compactInput = batch.map((s: Record<string, unknown>) => ({
          id: String(s.id),
          startTime: Number(s.startTime),
          endTime: Number(s.endTime),
          segmentType: String(s.segmentType),
          speakerName: String(s.speakerName),
          sceneVisual: String(s.sceneVisual),
          originalDialogue: String(s.originalDialogue),
          currentText: String(s.translatedText),
        }));

        const prompt = [
          `Adapt and translate this synchronized video script batch into natural ${lang}.`,
          `Source language context: ${String(sourceLanguage || 'Foreign Language')}.`,
          `Tone directive: ${getToneDirective(String(recapTone || 'movie-recap'))}`,
          ...(isDialogueOnlyTranslate
            ? []
            : [`Depth directive: ${getDepthDirective(String(narrationDepth || 'detailed'), 0)}`]),
          '',
          'Rules:',
          '1. Preserve every segment id exactly.',
          isDialogueOnlyTranslate
            ? `2. Translate ONLY the spoken dialogue naturally into ${lang}. Do NOT add storytelling narration or visual commentary.`
            : `2. Keep narration clear, natural, and connected from beat to beat in ${lang} without making lines overly wordy.`,
          '3. Keep each translatedText concise (~1.6–1.9 words/sec or equivalent calm spoken length) so it finishes comfortably inside its (endTime - startTime) window.',
          `Segments JSON:\n${JSON.stringify(compactInput)}`,
        ].join('\n');

        const parsed = await withApiKeyFallback(async ({ ai, hasNextKey }) => {
          const response = await withModelFallback(
            ANALYSIS_MODELS,
            (model) =>
              ai.models.generateContent({
                model,
                contents: prompt,
                config: {
                  systemInstruction: `You are an expert audiovisual translator and movie-recap script adapter writing strictly in ${lang}. Return strictly JSON matching the schema.`,
                  responseMimeType: 'application/json',
                  responseSchema: {
                    type: Type.OBJECT,
                    properties: {
                      translations: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            id: { type: Type.STRING },
                            translatedText: { type: Type.STRING },
                            emotionStyle: { type: Type.STRING },
                          },
                          required: ['id', 'translatedText', 'emotionStyle'],
                        },
                      },
                    },
                    required: ['translations'],
                  },
                },
              }),
            hasNextKey
          );

          return JSON.parse((response.text ?? '{}').trim());
        });

        if (Array.isArray(parsed.translations)) {
          allTranslations.push(...parsed.translations);
        }
      }

      const translatedMap = new Map(allTranslations.map((t) => [t.id, t.translatedText]));
      const updatedSegmentsForMeta = segments.map((s: Record<string, unknown>) => ({
        ...s,
        translatedText: translatedMap.get(String(s.id)) || s.translatedText,
      }));

      const metadata = await generateMetadataWithGemini({
        title: String(title || ''),
        synopsis: String(synopsis || ''),
        detectedSourceLanguage: String(sourceLanguage || 'Foreign Language'),
        targetLanguage: lang,
        recapTone: String(recapTone || 'movie-recap'),
        segments: updatedSegmentsForMeta,
      });

      res.json({
        title: metadata.title,
        synopsis: metadata.shortDescription || String(synopsis || ''),
        shortDescription: metadata.shortDescription,
        hashtags: metadata.hashtags,
        tags: metadata.tags,
        translations: allTranslations,
      });
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/generate-metadata', async (req, res) => {
    try {
      const {
        title,
        synopsis,
        detectedSourceLanguage,
        targetLanguage,
        recapTone,
        segments,
      } = req.body || {};

      const segmentList = Array.isArray(segments) ? segments : [];
      if (segmentList.length === 0 && !String(title || '').trim() && !String(synopsis || '').trim()) {
        res.status(400).json({ error: 'Analyze a video first before generating title, hashtags, and tags.' });
        return;
      }

      const lang =
        typeof targetLanguage === 'string' && targetLanguage.trim()
          ? targetLanguage.trim().slice(0, 60)
          : 'English';

      const metadata = await generateMetadataWithGemini({
        title: typeof title === 'string' ? title : '',
        synopsis: typeof synopsis === 'string' ? synopsis : '',
        detectedSourceLanguage:
          typeof detectedSourceLanguage === 'string' ? detectedSourceLanguage : 'Foreign Language',
        targetLanguage: lang,
        recapTone: typeof recapTone === 'string' ? recapTone : 'movie-recap',
        segments: segmentList,
      });

      res.json(metadata);
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/enrich-script', async (req, res) => {
    try {
      const {
        title,
        synopsis,
        detectedSourceLanguage,
        targetLanguage,
        recapTone,
        narrationDepth,
        videoDurationSeconds,
        characters,
        segments,
      } = req.body || {};

      if (!Array.isArray(segments) || segments.length === 0) {
        res.status(400).json({ error: 'Analyze a video first before expanding the story.' });
        return;
      }

      const lang =
        typeof targetLanguage === 'string' && targetLanguage.trim()
          ? targetLanguage.trim().slice(0, 60)
          : 'English';
      const tone =
        typeof recapTone === 'string' && recapTone.trim() ? recapTone.trim() : 'movie-recap';
      const depth =
        typeof narrationDepth === 'string' && narrationDepth.trim()
          ? narrationDepth.trim()
          : 'detailed';
      const durationLimit = Number(videoDurationSeconds || 0);

      const compactInput = [...segments]
        .sort((a: Record<string, unknown>, b: Record<string, unknown>) => Number(a.startTime) - Number(b.startTime))
        .map((s: Record<string, unknown>) => ({
          id: String(s.id),
          startTime: Number(s.startTime),
          endTime: Number(s.endTime),
          segmentType: String(s.segmentType),
          speakerName: String(s.speakerName),
          speakerGender: String(s.speakerGender),
          sceneVisual: String(s.sceneVisual || ''),
          originalDialogue: String(s.originalDialogue || ''),
          translatedText: String(s.translatedText || ''),
          emotionStyle: String(s.emotionStyle || ''),
        }));

      const isDialogueOnlyEnrich = tone === 'dialogue-only';
      const batchSize = 65;
      const collectedEnriched: unknown[] = [];
      let latestTitle = String(title || 'Untitled Video Recap');
      let latestSynopsis = String(synopsis || '');

      for (let i = 0; i < compactInput.length; i += batchSize) {
        const batch = compactInput.slice(i, i + batchSize);
        const batchStart = batch[0]?.startTime ?? 0;
        const batchEnd =
          i + batchSize >= compactInput.length && durationLimit > 0
            ? durationLimit
            : batch[batch.length - 1]?.endTime ?? durationLimit;

        const prompt = isDialogueOnlyEnrich
          ? [
              `Refine and polish the spoken character dialogue translations in ${lang} so they sound natural, emotional, and lip-sync timed WITHOUT adding any narration.`,
              durationLimit > 0 ? `Total video duration: ${durationLimit.toFixed(1)} seconds (this batch window: ${batchStart.toFixed(1)}s–${batchEnd.toFixed(1)}s).` : '',
              `Source language: ${String(detectedSourceLanguage || 'Foreign Language')}.`,
              `Tone directive: ${getToneDirective(tone)}`,
              `Title: ${latestTitle}`,
              `Synopsis: ${latestSynopsis}`,
              '',
              'Your task:',
              '1. Keep strictly ONLY "dialogue" segments with their accurate speakerName, speakerGender, and timestamps.',
              '2. Improve translatedText so every spoken line sounds natural in ' + lang + ' and fits comfortably within (endTime - startTime).',
              '3. NEVER add "narration" or "Narrator" segments or describe silent visual actions.',
              `Existing Script Batch JSON:\n${JSON.stringify(batch)}`,
            ]
              .filter(Boolean)
              .join('\n')
          : [
              `Refine and connect this movie-recap script batch in ${lang} while maintaining calm spoken pacing and comfortable silent pauses (1.5s–4.5s) like Balanced Recap.`,
              durationLimit > 0 ? `Total video duration: ${durationLimit.toFixed(1)} seconds (this batch window: ${batchStart.toFixed(1)}s–${batchEnd.toFixed(1)}s).` : '',
              `Source language: ${String(detectedSourceLanguage || 'Foreign Language')}.`,
              `Tone directive: ${getToneDirective(tone)}`,
              getDepthDirective(depth, Math.max(0, batchEnd - batchStart)),
              `Title: ${latestTitle}`,
              `Synopsis: ${latestSynopsis}`,
              '',
              'Your task:',
              '1. Polish narration lines so they clearly describe character actions/expressions and key visible objects/props with smooth story connections, while keeping wording concise enough to speak calmly and clearly (~1.6–1.9 words/sec).',
              `2. Fill ONLY overly large dead gaps (>= 4.8s) inside ${batchStart.toFixed(1)}s–${batchEnd.toFixed(1)}s—do NOT remove normal 1.5s–4.5s silent breathing pauses between scenes.`,
              '3. Keep all existing "dialogue" segments accurate to their speakerName, speakerGender, and exact timestamp.',
              `4. Give each scene enough duration (endTime - startTime) for its TTS in ${lang} to finish calmly before the inter-scene pause begins.`,
              '5. Ensure segments are chronological, non-overlapping, within the batch window, and scene-to-scene silent pauses stay between 1.5s–4.5s (strictly <= 6.0s).',
              `Existing Script Batch JSON:\n${JSON.stringify(batch)}`,
            ]
              .filter(Boolean)
              .join('\n');

        const parsed = await withApiKeyFallback(async ({ ai, hasNextKey }) => {
          const response = await withModelFallback(
            ANALYSIS_MODELS,
            (model) =>
              ai.models.generateContent({
                model,
                contents: prompt,
                config: {
                  systemInstruction: `You are a master film-recap screenwriter and dubbing editor writing strictly in ${lang}. Output strictly JSON matching the schema.`,
                  responseMimeType: 'application/json',
                  responseSchema: {
                    type: Type.OBJECT,
                    properties: {
                      title: { type: Type.STRING },
                      synopsis: { type: Type.STRING },
                      segments: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            id: { type: Type.STRING },
                            startTime: { type: Type.NUMBER },
                            endTime: { type: Type.NUMBER },
                            segmentType: { type: Type.STRING },
                            speakerName: { type: Type.STRING },
                            speakerGender: { type: Type.STRING },
                            sceneVisual: { type: Type.STRING },
                            originalDialogue: { type: Type.STRING },
                            translatedText: { type: Type.STRING },
                            emotionStyle: { type: Type.STRING },
                          },
                          required: [
                            'startTime',
                            'endTime',
                            'segmentType',
                            'speakerName',
                            'speakerGender',
                            'sceneVisual',
                            'originalDialogue',
                            'translatedText',
                            'emotionStyle',
                          ],
                        },
                      },
                    },
                    required: ['title', 'synopsis', 'segments'],
                  },
                },
              }),
            hasNextKey
          );

          return JSON.parse((response.text ?? '{}').trim());
        });

        if (i === 0) {
          if (parsed.title) latestTitle = String(parsed.title);
          if (parsed.synopsis) latestSynopsis = String(parsed.synopsis);
        }
        if (Array.isArray(parsed.segments)) {
          collectedEnriched.push(...parsed.segments);
        }
      }

      const normalized = normalizeCharactersAndSegments(
        [],
        collectedEnriched,
        durationLimit,
        Array.isArray(characters) ? characters : undefined,
        isDialogueOnlyEnrich
      );

      res.json({
        title: latestTitle || String(title || 'Untitled Video Recap'),
        synopsis: latestSynopsis || String(synopsis || ''),
        characters: normalized.characters,
        segments: normalized.segments,
      });
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

const EDGE_VOICE_BY_LANGUAGE: Record<string, { Male: string; Female: string }> = {
  khmer: { Male: 'km-KH-PisethNeural', Female: 'km-KH-SreymomNeural' },
  english: { Male: 'en-US-AndrewNeural', Female: 'en-US-AvaNeural' },
  chinese: { Male: 'zh-CN-YunxiNeural', Female: 'zh-CN-XiaoxiaoNeural' },
  'mandarin chinese': { Male: 'zh-CN-YunxiNeural', Female: 'zh-CN-XiaoxiaoNeural' },
  thai: { Male: 'th-TH-NiwatNeural', Female: 'th-TH-PremwadeeNeural' },
  vietnamese: { Male: 'vi-VN-NamMinhNeural', Female: 'vi-VN-HoaiMyNeural' },
  japanese: { Male: 'ja-JP-KeitaNeural', Female: 'ja-JP-NanamiNeural' },
  korean: { Male: 'ko-KR-InJoonNeural', Female: 'ko-KR-SunHiNeural' },
  french: { Male: 'fr-FR-HenriNeural', Female: 'fr-FR-DeniseNeural' },
  spanish: { Male: 'es-ES-AlvaroNeural', Female: 'es-ES-ElviraNeural' },
  german: { Male: 'de-DE-ConradNeural', Female: 'de-DE-KatjaNeural' },
  hindi: { Male: 'hi-IN-MadhurNeural', Female: 'hi-IN-SwaraNeural' },
  arabic: { Male: 'ar-SA-HamedNeural', Female: 'ar-SA-ZariyahNeural' },
  indonesian: { Male: 'id-ID-ArdiNeural', Female: 'id-ID-GadisNeural' },
  tagalog: { Male: 'fil-PH-AngeloNeural', Female: 'fil-PH-BlessicaNeural' },
  portuguese: { Male: 'pt-BR-AntonioNeural', Female: 'pt-BR-FranciscaNeural' },
  italian: { Male: 'it-IT-DiegoNeural', Female: 'it-IT-ElsaNeural' },
  russian: { Male: 'ru-RU-DmitryNeural', Female: 'ru-RU-SvetlanaNeural' },
  turkish: { Male: 'tr-TR-AhmetNeural', Female: 'tr-TR-EmelNeural' },
};

function resolveEdgeTtsVoice(
  targetLanguage: unknown,
  speakerGender: unknown,
  requestedEdgeVoice: unknown
): string {
  if (
    typeof requestedEdgeVoice === 'string' &&
    /^[a-z]{2,3}-[A-Z]{2}-.+Neural$/i.test(requestedEdgeVoice.trim())
  ) {
    return requestedEdgeVoice.trim();
  }
  const langKey =
    typeof targetLanguage === 'string' ? targetLanguage.trim().toLowerCase() : '';
  const gender: 'Male' | 'Female' =
    speakerGender === 'Female' ? 'Female' : 'Male';
  const pair = EDGE_VOICE_BY_LANGUAGE[langKey] || EDGE_VOICE_BY_LANGUAGE.english;
  return pair[gender];
}

async function synthesizeWithEdgeTts(text: string, edgeVoice: string): Promise<Buffer> {
  const tts = new EdgeTTS();
  await tts.synthesize(text, edgeVoice);
  const mp3Buf = tts.toBuffer();
  if (!mp3Buf || mp3Buf.length === 0) {
    throw new Error('Microsoft Edge TTS returned empty audio.');
  }

  const ffmpegBin = await ensureFfmpegBinary();
  const tempId = crypto.randomUUID();
  const tmpMp3 = path.join(TTS_CACHE_DIR, `${tempId}.mp3`);
  const tmpWav = path.join(TTS_CACHE_DIR, `${tempId}.tmp.wav`);
  try {
    fs.writeFileSync(tmpMp3, mp3Buf);
    await execFileAsync(ffmpegBin, [
      '-y',
      '-i',
      tmpMp3,
      '-ar',
      '24000',
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      tmpWav,
    ]);
    return fs.readFileSync(tmpWav);
  } finally {
    try {
      if (fs.existsSync(tmpMp3)) fs.unlinkSync(tmpMp3);
    } catch {
      // ignore cleanup failure
    }
    try {
      if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav);
    } catch {
      // ignore cleanup failure
    }
  }
}

  app.post('/api/tts', async (req, res) => {
    try {
      const {
        text,
        voiceName,
        mode,
        emotionStyle,
        speakerName,
        ttsProvider,
        edgeVoice,
        targetLanguage,
        speakerGender,
      } = req.body || {};

      if (typeof text !== 'string' || !text.trim()) {
        res.status(400).json({ error: 'Text is required for speech generation.' });
        return;
      }

      const cleanText = text.trim().slice(0, 1500);
      const useEdgeTts = ttsProvider === 'edge';

      if (useEdgeTts) {
        const selectedEdgeVoice = resolveEdgeTtsVoice(
          targetLanguage,
          speakerGender,
          edgeVoice
        );
        const wavBytes = await synthesizeWithEdgeTts(cleanText, selectedEdgeVoice);
        const durationSeconds = Math.max(
          0.2,
          Number(((wavBytes.length - 44) / 48000).toFixed(2))
        );
        const serverAudioId = crypto.randomUUID();
        fs.writeFileSync(path.join(TTS_CACHE_DIR, `${serverAudioId}.wav`), wavBytes);
        res.json({
          audioBase64: wavBytes.toString('base64'),
          mimeType: 'audio/wav',
          durationSeconds,
          serverAudioId,
          ttsProvider: 'edge',
          edgeVoice: selectedEdgeVoice,
        });
        return;
      }

      if (typeof voiceName !== 'string' || !ALL_VOICES.has(voiceName)) {
        res.status(400).json({ error: 'Invalid voice selection.' });
        return;
      }

      const isNarration = mode !== 'dialogue';
      if (isNarration && !MALE_VOICES.has(voiceName)) {
        res.status(400).json({
          error: 'Main storytelling narration is restricted to a Male narrator voice.',
        });
        return;
      }

      const ttsModels = isNarration
        ? ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts', 'gemini-2.5-flash-preview-tts']
        : ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts'];
      const styleHint =
        typeof emotionStyle === 'string' && emotionStyle.trim()
          ? emotionStyle.trim().slice(0, 160)
          : isNarration
            ? 'Clear, engaging cinematic male movie recap narrator'
            : 'Natural expressive character dialogue';

      const speechMetadata: Record<string, string> = { style: styleHint };
      if (!isNarration && typeof speakerName === 'string' && speakerName.trim()) {
        speechMetadata.speaker = speakerName.trim().slice(0, 60);
      }

      const base64Audio = await withApiKeyFallback(async ({ ai, hasNextKey }) => {
        const response = await withModelFallback(
          ttsModels,
          async (model) => {
            const buildRequest = (includeSpeechMetadata: boolean) => ({
              model,
              contents: [
                {
                  role: 'user',
                  parts: [
                    includeSpeechMetadata
                      ? {
                          text: cleanText,
                          speechMetadata,
                        }
                      : {
                          text: cleanText,
                        },
                  ],
                },
              ],
              config: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName },
                  },
                },
              },
            });

            const supportsSpeechMetadata = !model.startsWith('gemini-2.5-');
            try {
              return await ai.models.generateContent(
                buildRequest(supportsSpeechMetadata)
              );
            } catch (err: unknown) {
              const msg = extractFullErrorText(err).toLowerCase();
              if (supportsSpeechMetadata && msg.includes('speech metadata')) {
                return await ai.models.generateContent(buildRequest(false));
              }
              throw err;
            }
          },
          hasNextKey
        );

        const audioData =
          response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
        if (!audioData) {
          throw new Error('Speech synthesis returned empty audio data.');
        }
        return audioData;
      });

      const wavBytes = Buffer.from(base64Audio, 'base64');
      // 24kHz mono 16-bit WAV -> 48,000 bytes/sec after 44-byte RIFF header
      const durationSeconds = Math.max(0.2, Number(((wavBytes.length - 44) / 48000).toFixed(2)));
      const serverAudioId = crypto.randomUUID();
      fs.writeFileSync(path.join(TTS_CACHE_DIR, `${serverAudioId}.wav`), wavBytes);

      res.json({
        audioBase64: base64Audio,
        mimeType: 'audio/wav',
        durationSeconds,
        serverAudioId,
      });
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/tts/ensure', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const missingIds: string[] = [];
    for (const rawId of ids) {
      const id = String(rawId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (!id) continue;
      if (!fs.existsSync(path.join(TTS_CACHE_DIR, `${id}.wav`))) {
        missingIds.push(id);
      }
    }
    res.json({ missingIds });
  });

  app.post('/api/tts/upload-batch', (req, res) => {
    try {
      const clips = Array.isArray(req.body?.clips) ? req.body.clips : [];
      let saved = 0;
      for (const clip of clips) {
        const id = String(clip?.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
        const b64 = String(clip?.audioBase64 || '');
        if (!id || !b64) continue;
        fs.writeFileSync(path.join(TTS_CACHE_DIR, `${id}.wav`), Buffer.from(b64, 'base64'));
        saved++;
      }
      res.json({ saved });
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  // Fast Server-Side Export Jobs (supports 2+ hour MP4 & WAV without browser OOM)
  app.post('/api/export-jobs', (req, res) => {
    try {
      const {
        serverVideoId,
        format,
        videoDuration,
        segments,
        originalVolume,
        voiceoverVolume,
        subtitleScale,
        fileSlug,
      } = req.body || {};

      const exportFmt: 'mp4' | 'wav' = format === 'wav' ? 'wav' : 'mp4';
      const segs = Array.isArray(segments) ? (segments as ServerExportSegment[]) : [];
      if (segs.length === 0) {
        res.status(400).json({ error: 'No script segments provided for export.' });
        return;
      }

      let videoRec: UploadedVideoRecord | null = null;
      if (exportFmt === 'mp4') {
        videoRec = getUploadedVideoRecord(String(serverVideoId || '').trim());
        if (!videoRec || !fs.existsSync(videoRec.filePath)) {
          res.status(404).json({ error: 'Source video not found on server for MP4 export.' });
          return;
        }
      }

      const jobId = crypto.randomUUID();
      exportJobs.set(jobId, {
        id: jobId,
        status: 'queued',
        progressPct: 1,
        statusMessage: 'Preparing server export...',
        format: exportFmt,
        createdAt: Date.now(),
      });

      const safeSlug =
        typeof fileSlug === 'string' && fileSlug.trim()
          ? fileSlug.trim().replace(/[^a-zA-Z0-9_-]+/g, '-')
          : 'kinodub-recap';

      void runExportJob(jobId, videoRec, {
        format: exportFmt,
        videoDuration: Number(videoDuration || 0),
        segments: segs,
        originalVolume: Number(originalVolume ?? 0.15),
        voiceoverVolume: Number(voiceoverVolume ?? 1),
        subtitleScale: Number(subtitleScale ?? 1),
        fileSlug: safeSlug,
      });

      res.json({ jobId });
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  app.get('/api/export-jobs/:jobId', (req, res) => {
    const job = exportJobs.get(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: 'Export job not found.' });
      return;
    }
    res.json({
      id: job.id,
      status: job.status,
      progressPct: job.progressPct,
      statusMessage: job.statusMessage,
      format: job.format,
      downloadName: job.downloadName,
      error: job.error,
    });
  });

  app.get('/api/export-jobs/:jobId/download', (req, res) => {
    const job = exportJobs.get(req.params.jobId);
    if (!job || job.status !== 'completed' || !job.outputPath || !fs.existsSync(job.outputPath)) {
      res.status(404).json({ error: 'Exported file is not ready or has expired.' });
      return;
    }
    const contentType = job.format === 'wav' ? 'audio/wav' : 'video/mp4';
    res.setHeader('Content-Type', contentType);
    res.download(job.outputPath, job.downloadName || `kinodub-export.${job.format}`);
  });

  app.post('/api/convert-mp4', uploadExportVideo.single('video'), async (req, res) => {
    req.setTimeout(10 * 60 * 1000);
    res.setTimeout(10 * 60 * 1000);

    const inputFile = req.file;
    if (!inputFile) {
      res.status(400).json({ error: 'Rendered video file is required for MP4 conversion.' });
      return;
    }

    const outputPath = path.join(UPLOAD_DIR, `${crypto.randomUUID()}.mp4`);
    const cleanupFiles = () => {
      fs.unlink(inputFile.path, () => {});
      fs.unlink(outputPath, () => {});
    };

    try {
      const ffmpegBin = await ensureFfmpegBinary();
      await execFileAsync(
        ffmpegBin,
        [
          '-y',
          '-i',
          inputFile.path,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '20',
          '-pix_fmt',
          'yuv420p',
          '-vf',
          'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-vsync',
          'cfr',
          '-r',
          '30',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-movflags',
          '+faststart',
          outputPath,
        ],
        { maxBuffer: 10 * 1024 * 1024 }
      );

      res.setHeader('Content-Type', 'video/mp4');
      res.sendFile(outputPath, (sendErr) => {
        cleanupFiles();
        if (sendErr && !res.headersSent) {
          res.status(500).json({ error: 'Failed to stream converted MP4 file.' });
        }
      });
    } catch (err) {
      cleanupFiles();
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: `MP4 encoding failed: ${msg}` });
    }
  });

  // Error handler for multer file size / type rejections
  app.use(
    (
      err: Error,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (err) {
        res.status(400).json({ error: err.message || 'Upload error' });
        return;
      }
      next();
    }
  );

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`KinoDub Studio server running on http://0.0.0.0:${PORT}`);
    void ensureFfmpegBinary().catch((err) => {
      console.warn('FFmpeg background pre-warm note:', err instanceof Error ? err.message : err);
    });
  });
}

startServer();
