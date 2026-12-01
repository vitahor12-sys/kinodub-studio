import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { GoogleGenAI, Type, createPartFromUri } from '@google/genai';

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

const ANALYSIS_MODELS = [
  ...(process.env.GEMINI_ANALYSIS_MODEL ? [process.env.GEMINI_ANALYSIS_MODEL] : []),
  'gemini-4-hydrogen',
  'gemini-3.1-pro-preview',
  'gemini-3.1-flash-lite',
];

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('GEMINI_API_KEY is not configured. Please add it in Settings > Secrets.');
  }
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

function isFallbackEligibleError(err: unknown): boolean {
  if (isTransientApiError(err)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('404') || msg.includes('NOT_FOUND');
}

async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      lastError = err;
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
  fn: (model: string) => Promise<T>
): Promise<T> {
  const uniqueModels = Array.from(new Set(models));
  let lastError: unknown;
  for (let i = 0; i < uniqueModels.length; i++) {
    const model = uniqueModels[i];
    try {
      return await withRetry(() => fn(model), 2);
    } catch (err: unknown) {
      lastError = err;
      const isLast = i === uniqueModels.length - 1;
      if (isLast || !isFallbackEligibleError(err)) {
        throw err;
      }
      console.warn(`Model ${model} unavailable (${err instanceof Error ? err.message : err}); falling back to ${uniqueModels[i + 1]}.`);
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

function resolveMimeType(file: Express.Multer.File): string {
  if (ALLOWED_VIDEO_MIMES.has(file.mimetype)) {
    return file.mimetype;
  }
  const ext = path.extname(file.originalname).toLowerCase();
  return EXTENSION_MIME_MAP[ext] || 'video/mp4';
}

function getToneDirective(tone: string): string {
  switch (tone) {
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
        ? `Aim for roughly ${Math.max(5, Math.round(durationSeconds / 3.5))} to ${Math.max(8, Math.round(durationSeconds / 2.5))} segments`
        : 'Break every 2.5–4.5 seconds of action into detailed segments';
      return [
        'NARRATION DEPTH — CONTINUOUS PLAY-BY-PLAY:',
        `- Cover 94%–98% of the entire video duration from 0.0s to the final second. ${targetSegs}.`,
        '- Leave almost NO silent gaps between segments (keep pauses between 0.08s and 0.35s). Never skip silent acting, walking, glances, tension-building shots, or scene transitions.',
        '- Describe micro-actions, facial expressions, body language, environmental cues, and inner motivations in vivid detail, explicitly linking each beat to what just happened and what follows.',
      ].join('\n');
    }
    case 'balanced': {
      const targetSegs = hasDur
        ? `Aim for roughly ${Math.max(3, Math.round(durationSeconds / 7))} to ${Math.max(5, Math.round(durationSeconds / 5))} segments`
        : 'Cover each major scene beat cleanly';
      return [
        'NARRATION DEPTH — BALANCED RECAP:',
        `- Cover 70%–82% of the video timeline. ${targetSegs}.`,
        '- Keep transitions smooth and connected while leaving brief breathing room for impactful background sound.',
      ].join('\n');
    }
    case 'detailed':
    default: {
      const targetSegs = hasDur
        ? `Aim for roughly ${Math.max(4, Math.round(durationSeconds / 5))} to ${Math.max(7, Math.round(durationSeconds / 3.5))} segments`
        : 'Break every 3.5–6 seconds of visual action or dialogue into rich segments';
      return [
        'NARRATION DEPTH — DETAILED STORY FLOW:',
        `- Cover 88%–95% of the entire video duration from 0.0s through the final second so the narration matches the full length of the acted video. ${targetSegs}.`,
        '- Keep gaps between consecutive segments small (typically 0.15s–0.6s, never exceeding 1.2s during active scenes). Do NOT leave long stretches of silent acting un-narrated.',
        '- Never write bare 1-line labels like "He walks in." Instead, write 2–3 vivid, flowing sentences (or well-paced multi-clause storytelling) per narration window describing who is acting, their expressions/intent, what visually happens, and how this moment connects seamlessly from the previous scene to the next.',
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
  existingCharacters?: NormalizedCharacter[]
): { characters: NormalizedCharacter[]; segments: NormalizedSegment[] } {
  const characterMap = new Map<string, NormalizedCharacter>();
  let maleIdx = 1; // offset from Charon narrator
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

  const mapped: NormalizedSegment[] = rawSegments
    .map((raw, idx) => {
      const seg = raw as Record<string, unknown>;
      const isDialogue = String(seg?.segmentType).toLowerCase() === 'dialogue';
      let rawStart = Math.max(0, Number(seg?.startTime ?? 0));
      let rawEnd = Math.max(rawStart + 0.8, Number(seg?.endTime ?? rawStart + 3.5));

      if (maxDur > 0) {
        rawStart = Math.min(rawStart, Math.max(0, maxDur - 0.8));
        rawEnd = Math.min(maxDur, Math.max(rawStart + 0.8, rawEnd));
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

      const charName = String(seg?.speakerName || 'Character').trim();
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
        originalDialogue: String(seg?.originalDialogue || ''),
        translatedText: String(seg?.translatedText || '').trim(),
        emotionStyle: String(seg?.emotionStyle || 'Expressive natural character delivery'),
      };
    })
    .filter((s) => s.translatedText.length > 0)
    .sort((a, b) => a.startTime - b.startTime);

  // Resolve any accidental overlaps cleanly while preserving scene sync
  const stabilized: NormalizedSegment[] = [];
  for (const seg of mapped) {
    if (stabilized.length === 0) {
      stabilized.push(seg);
      continue;
    }
    const prev = stabilized[stabilized.length - 1];
    if (seg.startTime < prev.endTime + 0.06) {
      if (seg.startTime >= prev.startTime + 0.86) {
        prev.endTime = Number((seg.startTime - 0.06).toFixed(2));
      } else {
        const shiftedStart = Number((prev.endTime + 0.06).toFixed(2));
        if (maxDur > 0 && shiftedStart >= maxDur - 0.4) {
          continue;
        }
        seg.startTime = shiftedStart;
        seg.endTime = Number(
          Math.max(seg.startTime + 0.8, maxDur > 0 ? Math.min(maxDur, seg.endTime) : seg.endTime).toFixed(2)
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

    let remoteFileName: string | undefined;

    try {
      const ai = getAiClient();
      const mimeType = resolveMimeType(uploadedFile);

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

      const durationNote =
        Number.isFinite(durationHint) && durationHint > 0
          ? `The video total duration is ${durationHint.toFixed(1)} seconds (0.0s to ${durationHint.toFixed(1)}s).`
          : 'Analyze the video continuously from 0.0 seconds through the very final second.';

      const prompt = [
        `Analyze this video exhaustively frame-by-frame and audio-by-audio from start to finish.`,
        durationNote,
        `Target narration & dialogue language: ${targetLanguage}.`,
        `Recap & dubbing directive: ${getToneDirective(recapTone)}`,
        '',
        getDepthDirective(narrationDepth, durationHint),
        '',
        'Rules for a continuous, rich, connected timeline script:',
        '1. Chronological & Gap-Free Coverage: Cover the ENTIRE video from near 0.0s to the end with strictly non-overlapping startTime and endTime (in seconds). Do NOT summarize an entire 15-second scene in a tiny 2-second line that leaves 13 seconds of silence. Instead, break longer acting sequences into consecutive 3.5–7.5 second beats so the voiceover keeps pace with the acted video.',
        '2. Narrator Role ("narration"): Use segmentType "narration" for storytelling, visual action breakdown, facial expressions, emotional tension, setting shifts, and transitions before/after dialogue. For ALL "narration" segments, speakerName MUST be "Narrator" and speakerGender MUST be "Male".',
        '3. Seamless Story Continuity: Write the narration as one continuous, engaging story—NOT disconnected bullet captions. Connect every segment smoothly to the previous and next moment using natural cause-and-effect, temporal flow, and suspenseful storytelling connectors in ' + targetLanguage + '.',
        '4. Character Dialogue ("dialogue"): Use segmentType "dialogue" when characters speak key on-screen lines. Identify a consistent character name and accurate speakerGender ("Male" or "Female"). Immediately follow silent reactions or post-dialogue consequences with a "narration" beat so the story never stalls.',
        '5. Rich Visual & Source Context: In sceneVisual, describe the setting, character posture, facial expression, and physical action in detail (at least 1–2 descriptive sentences). In originalDialogue, transcribe or summarize the spoken foreign-language audio (or "[Visual Action — silent beat]" if silent).',
        `6. Paced Spoken Density in ${targetLanguage}: Write natural, vivid, idiomatic ${targetLanguage} storytelling (avoid stiff word-for-word translation). Fill each segment's (endTime - startTime) window comfortably at a natural speaking pace (~2.3–2.8 words/sec in English, or natural equivalent pacing in ${targetLanguage}) so the narration feels full, descriptive, and synchronized with the video.`,
        '7. Expressive Direction: Provide a specific emotionStyle (e.g., "Suspenseful, steady cinematic narrator", "Urgent whisper", "Shocked confrontation") to guide Text-to-Speech delivery.',
      ].join('\n');

      const response = await withModelFallback(ANALYSIS_MODELS, (model) =>
        ai.models.generateContent({
          model,
          contents: [
            createPartFromUri(activeFile.uri!, activeFile.mimeType || mimeType),
            { text: prompt },
          ],
          config: {
            systemInstruction:
              'You are an expert film recap storyteller, multimodal video analyst, and dubbing director. Your top priority is rich, descriptive, uninterrupted storytelling continuity that matches the full runtime of the acted video without leaving sparse gaps. Output strictly valid JSON matching the requested schema.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                title: {
                  type: Type.STRING,
                  description: 'Engaging recap title in the target language.',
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
                'detectedSourceLanguage',
                'synopsis',
                'videoDurationSeconds',
                'characters',
                'segments',
              ],
            },
          },
        })
      );

      const rawText = (response.text ?? '{}').trim();
      const parsed = JSON.parse(rawText);

      const effectiveDuration =
        durationHint > 0 ? durationHint : Number(parsed.videoDurationSeconds || 0);
      const rawChars = Array.isArray(parsed.characters) ? parsed.characters : [];
      const rawSegments = Array.isArray(parsed.segments) ? parsed.segments : [];
      const { characters, segments } = normalizeCharactersAndSegments(
        rawChars,
        rawSegments,
        effectiveDuration
      );

      res.json({
        title: String(parsed.title || 'Untitled Video Recap'),
        detectedSourceLanguage: String(parsed.detectedSourceLanguage || 'Foreign Language'),
        synopsis: String(parsed.synopsis || ''),
        videoDurationSeconds: effectiveDuration,
        characters,
        segments,
      });
    } catch (err) {
      const { status, message } = getErrorMessage(err);
      res.status(status).json({ error: message });
    } finally {
      fs.unlink(uploadedFile.path, () => {});
      if (remoteFileName) {
        try {
          const ai = getAiClient();
          await ai.files.delete({ name: remoteFileName });
        } catch {
          // Ignore cleanup errors
        }
      }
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

      const ai = getAiClient();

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

      const prompt = [
        `Adapt and translate this synchronized video recap script into natural, vivid, storytelling ${targetLanguage.trim()}.`,
        `Source language context: ${String(sourceLanguage || 'Foreign Language')}.`,
        `Tone directive: ${getToneDirective(String(recapTone || 'movie-recap'))}`,
        `Depth directive: ${getDepthDirective(String(narrationDepth || 'detailed'), 0)}`,
        `Current title: ${String(title || '')}`,
        `Current synopsis: ${String(synopsis || '')}`,
        '',
        'Rules:',
        '1. Preserve every segment id exactly.',
        '2. Do NOT over-condense or strip out visual/emotional detail. Expand sparse lines using the sceneVisual context and connect each narration segment smoothly to the previous and next beat so the story flows continuously.',
        '3. Ensure each translatedText fits naturally inside its (endTime - startTime) window when spoken aloud.',
        `Segments JSON:\n${JSON.stringify(compactInput)}`,
      ].join('\n');

      const response = await withModelFallback(ANALYSIS_MODELS, (model) =>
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
              required: ['title', 'synopsis', 'translations'],
            },
          },
        })
      );

      const parsed = JSON.parse((response.text ?? '{}').trim());
      res.json(parsed);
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

      const ai = getAiClient();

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

      const prompt = [
        `Expand and seamlessly connect this movie-recap script in ${lang} so the narration matches the richness and continuous flow of the acted video.`,
        durationLimit > 0 ? `Total video duration: ${durationLimit.toFixed(1)} seconds.` : '',
        `Source language: ${String(detectedSourceLanguage || 'Foreign Language')}.`,
        `Tone directive: ${getToneDirective(tone)}`,
        getDepthDirective(depth === 'balanced' ? 'detailed' : depth, durationLimit),
        `Title: ${String(title || '')}`,
        `Synopsis: ${String(synopsis || '')}`,
        '',
        'Your task:',
        '1. Enrich thin narration lines with vivid descriptions of character expressions, actions, emotional stakes, and cause-and-effect storytelling links from the previous beat to the next.',
        '2. Fill large un-narrated gaps (>= 1.5s) between segments or before the video ends by either extending adjacent narration time windows or inserting new bridging "narration" segments (speakerName: "Narrator", speakerGender: "Male") that maintain continuous story flow.',
        '3. Keep all existing "dialogue" segments accurate to their speakerName, speakerGender, and timecode (you may add narration setup before or reaction commentary after dialogue).',
        `4. Write every translatedText in natural, engaging, idiomatic ${lang} paced cleanly for its (endTime - startTime) speaking window.`,
        '5. Ensure startTime and endTime are strictly chronological, non-overlapping, and within [0, videoDuration].',
        `Existing Script JSON:\n${JSON.stringify(compactInput)}`,
      ]
        .filter(Boolean)
        .join('\n');

      const response = await withModelFallback(ANALYSIS_MODELS, (model) =>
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
        })
      );

      const parsed = JSON.parse((response.text ?? '{}').trim());
      const rawSegments = Array.isArray(parsed.segments) ? parsed.segments : [];
      const normalized = normalizeCharactersAndSegments(
        [],
        rawSegments,
        durationLimit,
        Array.isArray(characters) ? characters : undefined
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

      const ai = getAiClient();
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

      const response = await withModelFallback(ttsModels, (model) =>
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
        })
      );

      const base64Audio =
        response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;

      if (!base64Audio) {
        throw new Error('Speech synthesis returned empty audio data.');
      }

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
