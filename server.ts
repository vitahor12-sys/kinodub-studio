import 'dotenv/config';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import multer from 'multer';
import { GoogleGenAI, Type, createPartFromUri } from '@google/genai';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

function resolveFfmpegBinary(): string {
  const candidates: string[] = [];
  if (process.env.FFMPEG_PATH) {
    candidates.push(process.env.FFMPEG_PATH);
  }
  try {
    const staticBin = require('ffmpeg-static') as string | null;
    if (staticBin) {
      candidates.push(staticBin);
    }
  } catch {
    // ignore if ffmpeg-static unavailable
  }
  candidates.push('/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg');

  for (const binPath of candidates) {
    if (binPath && fs.existsSync(binPath)) {
      try {
        fs.chmodSync(binPath, 0o755);
      } catch {
        // ignore chmod errors on read-only paths
      }
      return binPath;
    }
  }
  return 'ffmpeg';
}

const PORT = Number(process.env.PORT || 3000);
const UPLOAD_DIR = path.join(os.tmpdir(), 'kinodub-uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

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
      .replace(/[^\p{L}\p{N}_]+/gu, '');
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

const ANALYSIS_MODELS = [
  ...(process.env.GEMINI_ANALYSIS_MODEL ? [process.env.GEMINI_ANALYSIS_MODEL] : []),
  'gemini-4-hydrogen',
  'gemini-3.1-pro-preview',
  'gemini-3.1-flash-lite',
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

function isTransientApiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('429') ||
    msg.includes('503') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('RESOURCE_EXHAUSTED')
  );
}

function isKeyOrQuotaRejectionError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toUpperCase();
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
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('404') || msg.includes('NOT_FOUND');
}

async function withRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 2,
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
      const jitter = Math.floor(Math.random() * 400);
      await new Promise((r) => setTimeout(r, 1200 * Math.pow(2, attempt - 1) + jitter));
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
    try {
      return await withRetry(() => fn(model), hasNextKey ? 1 : 2, hasNextKey);
    } catch (err: unknown) {
      lastError = err;
      const isLast = i === uniqueModels.length - 1;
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

async function withApiKeyFallback<T>(
  fn: (ctx: KeyAttemptContext) => Promise<T>
): Promise<T> {
  const keys = getGeminiApiKeys();
  let lastError: unknown;

  for (let i = 0; i < keys.length; i++) {
    const ai = createAiClient(keys[i]);
    const hasNextKey = i < keys.length - 1;
    try {
      return await fn({
        ai,
        keyIndex: i,
        totalKeys: keys.length,
        hasNextKey,
      });
    } catch (err: unknown) {
      lastError = err;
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
            seg.startTime + 0.8,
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
  if (raw.includes('GEMINI_API_KEY')) {
    return { status: 500, message: raw };
  }
  if (raw.includes('API_KEY_INVALID') || raw.includes('PERMISSION_DENIED')) {
    return {
      status: 403,
      message: 'Gemini API key is invalid or unauthorized. Check Settings > Secrets.',
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return {
      status: 429,
      message: 'Rate limit reached on the Gemini API. Wait a few seconds and try again.',
    };
  }
  if (raw.includes('UNAVAILABLE') || raw.includes('503')) {
    return {
      status: 503,
      message: 'Gemini models are temporarily experiencing high demand. Please try again in a few moments.',
    };
  }
  return { status: 500, message: raw || 'Unexpected server error.' };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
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
      const resultPayload = await withApiKeyFallback(async ({ ai, hasNextKey }) => {
        let remoteFileName: string | undefined;

        try {
          const uploaded = await ai.files.upload({
            file: uploadedFile.path,
            config: { mimeType },
          });

          if (!uploaded.name) {
            throw new Error('Failed to register uploaded video with Gemini Files API.');
          }
          remoteFileName = uploaded.name;

          // Poll until Gemini finishes processing the video frames and audio track
          let activeFile = uploaded;
          const pollStart = Date.now();
          while (activeFile.state === 'PROCESSING') {
            if (Date.now() - pollStart > 120_000) {
              throw new Error('Video processing timed out. Try a shorter clip.');
            }
            await new Promise((r) => setTimeout(r, 2000));
            activeFile = await ai.files.get({ name: remoteFileName });
          }

          if (activeFile.state === 'FAILED' || !activeFile.uri) {
            throw new Error('Gemini could not process this video file format.');
          }

          const isDialogueOnly = recapTone === 'dialogue-only';
          const durationNote =
            Number.isFinite(durationHint) && durationHint > 0
              ? `The video total duration is ${durationHint.toFixed(1)} seconds (0.0s to ${durationHint.toFixed(1)}s).`
              : 'Analyze the video continuously from 0.0 seconds through the very final second.';

          const prompt = isDialogueOnly
            ? [
                `Transcribe and translate ONLY the actual words spoken by people/characters in this video from 0.0s until the very end.`,
                durationNote,
                `Target dubbing language: ${targetLanguage}.`,
                `Directive: ${getToneDirective(recapTone)}`,
                '',
                'Strict Pure-Dialogue Dubbing Rules:',
                '1. ZERO NARRATION / NO STORYTELLING: Do NOT generate ANY "narration" or "Narrator" segments. Do NOT narrate silent visual actions, movements, objects, or scenery. Leave silent scenes completely empty (no segment).',
                '2. Spoken Speech Only: Create a segment ONLY when a person/character in the video speaks audible dialogue or voice lines.',
                '3. Character Identification: Every segment MUST have segmentType "dialogue", a consistent speakerName (e.g. "Man 1", "Woman 1", or character name), and accurate speakerGender ("Male" or "Female").',
                `4. Exact Audio-Visual Speech Sync: Anchor startTime and endTime to the exact second the speaker starts and stops talking. Translate what they actually say naturally into ${targetLanguage} inside translatedText, calibrated to fit (endTime - startTime) cleanly when spoken aloud.`,
                '5. Context Fields: In originalDialogue, put the exact transcribed speech heard in the video. In sceneVisual, briefly note who is speaking.',
                '6. Expressive Direction: Provide a specific emotionStyle matching the speaker’s real vocal tone (e.g., "Natural conversational", "Urgent shout", "Soft emotional plea").',
                `7. Publish & Hook Kit: Also output a catchy movie/video hook title (title) in ${targetLanguage}, a punchy 2-4 sentence social shortDescription explaining the video's main hook and tension without spoiling everything, 10-14 hashtags mixing popular trend tags (e.g. #MovieRecap #MustWatch #FilmDub #ViralVideo) with specific story hook keywords, and 12-18 popular searchable SEO upload tags (without #).`,
              ].join('\n')
            : [
                `Analyze this video exhaustively frame-by-frame and audio-by-audio from 0.0s ALL THE WAY until the very final second.`,
                durationNote,
                `Target narration & dialogue language: ${targetLanguage}.`,
                `Recap & dubbing directive: ${getToneDirective(recapTone)}`,
                '',
                getDepthDirective(narrationDepth, durationHint),
                '',
                'Rules for a clear, well-paced, synchronized timeline script:',
                '1. Full Start-to-Finish Coverage & Comfortable Pauses: Cover the video from start through the final scene (' + (durationHint > 0 ? `${durationHint.toFixed(1)}s` : 'end of video') + ') with non-overlapping startTime and endTime. Give every scene enough duration for its TTS to finish cleanly BEFORE the pause to the next scene, and leave comfortable silent pauses of 1.5s–4.5s between scenes (strictly <= 6.0s max).',
                '2. Character Actions & Objects/Items on Screen: In narration segments, clearly describe BOTH what the characters are doing (movement, gaze, facial expression, reaction) AND key objects/items/props visible on screen (e.g., bags, phones, documents, weapons, vehicles, doors, lighting) without overcrowding the spoken sentence.',
                '3. Narrator Role ("narration"): Use segmentType "narration" for storytelling, action/object description, and smooth transitions before/after dialogue. For ALL "narration" segments, speakerName MUST be "Narrator" and speakerGender MUST be "Male".',
                '4. Seamless Story Continuity: Write the narration as a smooth, engaging story—NOT robotic bullet labels. Connect beats naturally in ' + targetLanguage + '.',
                '5. Character Dialogue ("dialogue"): Use segmentType "dialogue" when characters speak key on-screen lines with consistent speakerName and accurate speakerGender ("Male" or "Female").',
                '6. Unhurried Spoken Pacing & A/V Sync: Anchor startTime and endTime to the visual beat. Keep translatedText concise (~1.6–1.9 words/sec in English, or equivalent relaxed spoken length in ' + targetLanguage + ') with ~20% timing margin inside (endTime - startTime) so the voiceover speaks calmly, clearly, and stays easy to understand without speeding up.',
                '7. Rich Visual & Source Context: In sceneVisual, list the characters, actions, objects/props, and setting in detail. In originalDialogue, transcribe or summarize the spoken foreign-language audio (or "[Visual Action — silent beat]" if silent).',
                '8. Expressive Direction: Provide a specific emotionStyle (e.g., "Suspenseful, steady cinematic narrator", "Urgent whisper", "Shocked confrontation") to guide Text-to-Speech delivery.',
                `9. Publish & Hook Kit: Output a high-CTR movie/recap hook title (title) in ${targetLanguage}, a compelling 2-4 sentence social shortDescription of this video's hook and premise, 10-14 hashtags combining popular trending recap/movie hashtags (e.g. #MovieRecap #FilmSummary #MustWatch #StoryExplained) with specific plot hook keywords, and 12-18 popular searchable SEO upload tags (plain keyword phrases without #).`,
              ].join('\n');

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
                  systemInstruction: isDialogueOnly
                    ? 'You are an expert audiovisual speech translator and multi-speaker dubbing director. Output ONLY spoken dialogue segments (segmentType: "dialogue") translating real human/character speech. NEVER output narrator lines or silent visual descriptions. Output strictly valid JSON matching the requested schema.'
                    : 'You are an expert film recap storyteller, multimodal video analyst, and dubbing director. Your top priority is rich, descriptive, uninterrupted storytelling continuity that matches the full runtime of the acted video without leaving sparse gaps. Output strictly valid JSON matching the requested schema.',
                  responseMimeType: 'application/json',
                  responseSchema: {
                    type: Type.OBJECT,
                    properties: {
                      title: {
                        type: Type.STRING,
                        description: 'Catchy, high-CTR movie/recap hook title in the target language.',
                      },
                      shortDescription: {
                        type: Type.STRING,
                        description:
                          'Engaging 2-4 sentence social/YouTube short description summarizing the video hook, premise, and stakes in the target language.',
                      },
                      hashtags: {
                        type: Type.ARRAY,
                        description:
                          '10-14 hashtags starting with # mixing popular trend tags and video-specific hook keywords.',
                        items: { type: Type.STRING },
                      },
                      tags: {
                        type: Type.ARRAY,
                        description:
                          '12-18 popular searchable SEO keyword tags (without #) for YouTube, TikTok, or Reels.',
                        items: { type: Type.STRING },
                      },
                      detectedSourceLanguage: {
                        type: Type.STRING,
                        description: 'Primary spoken or visual language detected in the source video.',
                      },
                      synopsis: {
                        type: Type.STRING,
                        description: 'Concise 1-2 sentence summary in the target language.',
                      },
                      videoDurationSeconds: {
                        type: Type.NUMBER,
                        description: 'Estimated total video duration in seconds.',
                      },
                      characters: {
                        type: Type.ARRAY,
                        description: 'Distinct speaking characters detected in dialogue segments.',
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            name: { type: Type.STRING },
                            gender: {
                              type: Type.STRING,
                              description: 'Must be "Male" or "Female".',
                            },
                            description: {
                              type: Type.STRING,
                              description: 'Brief visual or role description of the character.',
                            },
                          },
                          required: ['name', 'gender', 'description'],
                        },
                      },
                      segments: {
                        type: Type.ARRAY,
                        description: 'Chronological timeline of synchronized narration and character dialogue.',
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            startTime: { type: Type.NUMBER },
                            endTime: { type: Type.NUMBER },
                            segmentType: {
                              type: Type.STRING,
                              description: 'Either "narration" or "dialogue".',
                            },
                            speakerName: { type: Type.STRING },
                            speakerGender: {
                              type: Type.STRING,
                              description: 'Must be "Male" for narration; "Male" or "Female" for dialogue.',
                            },
                            sceneVisual: {
                              type: Type.STRING,
                              description: 'Brief description of the visual action in this timeframe.',
                            },
                            originalDialogue: {
                              type: Type.STRING,
                              description: 'Original foreign speech heard or "[Visual Action]" if silent.',
                            },
                            translatedText: {
                              type: Type.STRING,
                              description: 'Translated recap narration or character dialogue in the target language.',
                            },
                            emotionStyle: {
                              type: Type.STRING,
                              description: 'Voice acting tone and pacing cue for TTS.',
                            },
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
            undefined,
            isDialogueOnly
          );

          if (isDialogueOnly) {
            // Only verify once if spoken dialogue continues near the tail without adding narration
            const lastEnd =
              normalized.segments.length > 0
                ? normalized.segments[normalized.segments.length - 1].endTime
                : 0;
            if (effectiveDuration > 0 && effectiveDuration - lastEnd > 10.0) {
              const tailPrompt = [
                `Check the video audio strictly from ${lastEnd.toFixed(2)}s to ${effectiveDuration.toFixed(2)}s for any remaining spoken human/character dialogue that has not been transcribed yet.`,
                `Target dubbing language: ${targetLanguage}.`,
                'Rules:',
                '1. Output ONLY segmentType "dialogue" for actual spoken words.',
                '2. NEVER generate narration or silent visual descriptions. If nobody speaks in this window, return an empty segments array [].',
              ].join('\n');

              const tailResponse = await withModelFallback(
                ANALYSIS_MODELS,
                (model) =>
                  ai.models.generateContent({
                    model,
                    contents: [
                      createPartFromUri(activeFile.uri!, activeFile.mimeType || mimeType),
                      { text: tailPrompt },
                    ],
                    config: {
                      systemInstruction:
                        'You are an audiovisual speech translator. Output ONLY spoken dialogue segments after the given timestamp, or [] if silent. Output strictly valid JSON.',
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

              const tailParsed = JSON.parse((tailResponse.text ?? '{}').trim());
              const tailChars = Array.isArray(tailParsed.characters) ? tailParsed.characters : [];
              const tailSegs = Array.isArray(tailParsed.segments) ? tailParsed.segments : [];
              if (tailSegs.length > 0) {
                rawChars.push(...tailChars);
                collectedSegments.push(...tailSegs);
                normalized = normalizeCharactersAndSegments(
                  rawChars,
                  collectedSegments,
                  effectiveDuration,
                  undefined,
                  true
                );
              }
            }
          } else {
            // Check for un-narrated gaps > 6.0s (start, between scenes, or before end of video) and fill them
            const findLargeGaps = (segs: NormalizedSegment[], totalDur: number) => {
              const gaps: { from: number; to: number }[] = [];
              if (segs.length === 0) {
                if (totalDur > 0) gaps.push({ from: 0, to: totalDur });
                return gaps;
              }
              if (segs[0].startTime > 6.0) {
                gaps.push({ from: 0, to: segs[0].startTime });
              }
              for (let i = 1; i < segs.length; i++) {
                const gap = segs[i].startTime - segs[i - 1].endTime;
                if (gap > 6.0) {
                  gaps.push({ from: segs[i - 1].endTime, to: segs[i].startTime });
                }
              }
              const lastEnd = segs[segs.length - 1].endTime;
              if (totalDur > 0 && totalDur - lastEnd > 5.5) {
                gaps.push({ from: lastEnd, to: totalDur });
              }
              return gaps;
            };

            for (let pass = 0; pass < 2 && effectiveDuration > 0; pass++) {
              const gaps = findLargeGaps(normalized.segments, effectiveDuration);
              if (gaps.length === 0) {
                break;
              }

              const gapSummary = gaps
                .map((g) => `${g.from.toFixed(2)}s to ${g.to.toFixed(2)}s`)
                .join(', ');
              const lastSeg = normalized.segments[normalized.segments.length - 1];

              const continuationPrompt = [
                `The timeline currently has un-narrated gaps exceeding the 6-second scene-to-scene delay limit or stopped before the end (${effectiveDuration.toFixed(2)}s).`,
                `Analyze and narrate specifically these missing time windows: ${gapSummary}.`,
                `Target narration & dialogue language: ${targetLanguage}.`,
                `Recap & dubbing directive: ${getToneDirective(recapTone)}`,
                lastSeg
                  ? `Keep the storytelling style and continuity consistent with existing beats (e.g. "${lastSeg.translatedText}").`
                  : '',
                'Rules:',
                '1. Generate chronological, non-overlapping scenes inside the missing windows above so that NO gap/delay exceeds 6.0 seconds, while keeping comfortable 1.5s–4.5s silent pauses between scenes.',
                '2. Give each scene enough duration so its TTS finishes calmly and completely before any inter-scene delay.',
                '3. Describe key character actions and visible objects/props/setting details clearly and concisely.',
                '4. Keep segmentType "narration" strictly speakerName "Narrator" (Male) and use "dialogue" for spoken character lines.',
                `5. Keep translatedText concise (~1.6–1.9 words/sec or equivalent relaxed spoken length in ${targetLanguage}) so the narrator speaks slowly, clearly, and stays easy to understand.`,
              ]
                .filter(Boolean)
                .join('\n');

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
                      systemInstruction:
                        'You are an expert film recap storyteller and multimodal video analyst. Continue the synchronized timeline from the given timestamp until the exact final second of the video. Output strictly valid JSON matching the schema.',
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
                undefined,
                false
              );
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

      const compactInput = segments.map((s: Record<string, unknown>) => ({
        id: String(s.id),
        startTime: Number(s.startTime),
        endTime: Number(s.endTime),
        segmentType: String(s.segmentType),
        speakerName: String(s.speakerName),
        sceneVisual: String(s.sceneVisual),
        originalDialogue: String(s.originalDialogue),
        currentText: String(s.translatedText),
      }));

      const isDialogueOnlyTranslate = String(recapTone || '') === 'dialogue-only';
      const prompt = [
        `Adapt and translate this synchronized video script into natural ${targetLanguage.trim()}.`,
        `Source language context: ${String(sourceLanguage || 'Foreign Language')}.`,
        `Tone directive: ${getToneDirective(String(recapTone || 'movie-recap'))}`,
        ...(isDialogueOnlyTranslate
          ? []
          : [`Depth directive: ${getDepthDirective(String(narrationDepth || 'detailed'), 0)}`]),
        `Current title: ${String(title || '')}`,
        `Current synopsis: ${String(synopsis || '')}`,
        '',
        'Rules:',
        '1. Preserve every segment id exactly.',
        isDialogueOnlyTranslate
          ? '2. Translate ONLY the spoken dialogue naturally with authentic emotion and conversational flow. Do NOT add storytelling narration or visual commentary.'
          : '2. Keep narration clear, natural, and connected from beat to beat without making lines overly wordy.',
        '3. Keep each translatedText concise (~1.6–1.9 words/sec or equivalent calm spoken length) so it finishes comfortably inside its (endTime - startTime) window without sounding rushed.',
        `4. Also adapt title, shortDescription (2-4 sentences), hashtags (10-14 #tags mixing popular trends + hook keywords), and tags (12-18 SEO keywords without #) into natural ${targetLanguage.trim()}.`,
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
                systemInstruction:
                  'You are an expert audiovisual translator and movie-recap script adapter. Return strictly JSON matching the schema.',
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    title: { type: Type.STRING },
                    synopsis: { type: Type.STRING },
                    shortDescription: { type: Type.STRING },
                    hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
                    tags: { type: Type.ARRAY, items: { type: Type.STRING } },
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
                  required: ['title', 'synopsis', 'shortDescription', 'hashtags', 'tags', 'translations'],
                },
              },
            }),
          hasNextKey
        );

        return JSON.parse((response.text ?? '{}').trim());
      });

      res.json({
        ...parsed,
        hashtags: normalizeHashtags(parsed.hashtags),
        tags: normalizeTags(parsed.tags),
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

      const compactContext = segmentList
        .slice(0, 65)
        .map((s: Record<string, unknown>) => ({
          time: `${Number(s.startTime || 0).toFixed(1)}s`,
          type: String(s.segmentType || ''),
          speaker: String(s.speakerName || ''),
          visual: String(s.sceneVisual || '').slice(0, 140),
          line: String(s.translatedText || s.originalDialogue || '').slice(0, 180),
        }));

      const prompt = [
        `Based on this analyzed video script and visual breakdown, create high-performing publishing metadata in ${lang}.`,
        `Source language context: ${String(detectedSourceLanguage || 'Foreign Language')}.`,
        `Video format/tone: ${String(recapTone || 'movie-recap')}.`,
        title ? `Current working title: ${String(title)}` : '',
        synopsis ? `Current synopsis: ${String(synopsis)}` : '',
        '',
        'Generate all 4 items strictly tailored to this exact video analysis:',
        `1. title: A catchy, high-CTR movie/video hook title in ${lang} (curiosity gap, emotional stakes, no clickbait lies).`,
        `2. shortDescription: A punchy 2-4 sentence description in ${lang} summarizing the core story hook, character conflict, and why viewers should watch until the end.`,
        '3. hashtags: 10-14 hashtags starting with # mixing popular high-reach trends (e.g. #MovieRecap #FilmSummary #StoryExplained #MustWatch #ViralReels) AND specific plot/genre/hook keywords from this video.',
        '4. tags: 12-18 popular searchable upload keyword tags (plain words/phrases WITHOUT #) covering movie genre, story theme, recap/dub keywords, and specific plot hooks.',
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
                systemInstruction:
                  'You are a viral film-recap & video SEO strategist. Return strictly valid JSON matching the schema.',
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

      res.json({
        title: String(parsed.title || title || 'Untitled Video Recap').trim(),
        shortDescription: String(parsed.shortDescription || synopsis || '').trim(),
        hashtags: normalizeHashtags(parsed.hashtags),
        tags: normalizeTags(parsed.tags),
      });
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
      const prompt = isDialogueOnlyEnrich
        ? [
            `Refine and polish the spoken character dialogue translations in ${lang} so they sound natural, emotional, and lip-sync timed WITHOUT adding any narration.`,
            durationLimit > 0 ? `Total video duration: ${durationLimit.toFixed(1)} seconds.` : '',
            `Source language: ${String(detectedSourceLanguage || 'Foreign Language')}.`,
            `Tone directive: ${getToneDirective(tone)}`,
            `Title: ${String(title || '')}`,
            `Synopsis: ${String(synopsis || '')}`,
            '',
            'Your task:',
            '1. Keep strictly ONLY "dialogue" segments with their accurate speakerName, speakerGender, and timestamps.',
            '2. Improve translatedText so every spoken line sounds natural in ' + lang + ' and fits comfortably within (endTime - startTime).',
            '3. NEVER add "narration" or "Narrator" segments or describe silent visual actions.',
            `Existing Script JSON:\n${JSON.stringify(compactInput)}`,
          ]
            .filter(Boolean)
            .join('\n')
        : [
            `Refine and connect this movie-recap script in ${lang} through the final scene while maintaining calm spoken pacing and comfortable silent pauses (1.5s–4.5s) like Balanced Recap.`,
            durationLimit > 0 ? `Total video duration: ${durationLimit.toFixed(1)} seconds.` : '',
            `Source language: ${String(detectedSourceLanguage || 'Foreign Language')}.`,
            `Tone directive: ${getToneDirective(tone)}`,
            getDepthDirective(depth, durationLimit),
            `Title: ${String(title || '')}`,
            `Synopsis: ${String(synopsis || '')}`,
            '',
            'Your task:',
            '1. Polish narration lines so they clearly describe character actions/expressions and key visible objects/props with smooth story connections, while keeping wording concise enough to speak calmly and clearly (~1.6–1.9 words/sec).',
            `2. Fill ONLY overly large dead gaps (>= 4.8s) or an un-narrated tail (> 5.5s before ${durationLimit > 0 ? `${durationLimit.toFixed(1)}s` : 'end'})—do NOT remove normal 1.5s–4.5s silent breathing pauses between scenes.`,
            '3. Keep all existing "dialogue" segments accurate to their speakerName, speakerGender, and exact timestamp.',
            `4. Give each scene enough duration (endTime - startTime) for its TTS in ${lang} to finish calmly before the inter-scene pause begins.`,
            '5. Ensure segments are chronological, non-overlapping, within [0, videoDuration], and scene-to-scene silent pauses stay between 1.5s–4.5s (strictly <= 6.0s).',
            `Existing Script JSON:\n${JSON.stringify(compactInput)}`,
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
                systemInstruction:
                  'You are a master film-recap screenwriter and dubbing editor. Transform sparse or disconnected timeline lines into a lush, cohesive, uninterrupted story with smooth scene-to-scene transitions. Output strictly JSON matching the schema.',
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

      const rawSegments = Array.isArray(parsed.segments) ? parsed.segments : [];
      const normalized = normalizeCharactersAndSegments(
        [],
        rawSegments,
        durationLimit,
        Array.isArray(characters) ? characters : undefined,
        isDialogueOnlyEnrich
      );

      res.json({
        title: String(parsed.title || title || 'Untitled Video Recap'),
        synopsis: String(parsed.synopsis || synopsis || ''),
        characters: normalized.characters,
        segments: normalized.segments,
      });
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/tts', async (req, res) => {
    try {
      const { text, voiceName, mode, emotionStyle, speakerName } = req.body || {};

      if (typeof text !== 'string' || !text.trim()) {
        res.status(400).json({ error: 'Text is required for speech generation.' });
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
      const cleanText = text.trim().slice(0, 1500);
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
          (model) =>
            ai.models.generateContent({
              model,
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: cleanText,
                      speechMetadata,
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
            }),
          hasNextKey
        );

        const audioData =
          response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
        if (!audioData) {
          throw new Error('Speech synthesis returned empty audio data.');
        }
        return audioData;
      });

      const wavBytes = Buffer.from(base64Audio, 'base64').length;
      // 24kHz mono 16-bit WAV -> 48,000 bytes/sec after 44-byte RIFF header
      const durationSeconds = Math.max(0.2, Number(((wavBytes - 44) / 48000).toFixed(2)));

      res.json({
        audioBase64: base64Audio,
        mimeType: 'audio/wav',
        durationSeconds,
      });
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    }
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
      const ffmpegBin = resolveFfmpegBinary();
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
  });
}

startServer();
