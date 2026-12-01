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
  'gemini-3.5-flash-lite',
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
      return 'Prioritize dubbing spoken character dialogue accurately with expressive emotional delivery, using concise Male Narrator bridges only to clarify visual transitions.';
    case 'documentary':
      return 'Deliver an informative, observant documentary-style narration explaining visual actions and context clearly, interspersed with key translated character quotes.';
    case 'fast-cut':
      return 'Write punchy, high-tempo short-form recap narration that hooks viewers immediately and moves rapidly across scene beats with crisp character dialogue inserts.';
    case 'movie-recap':
    default:
      return 'Write a compelling, cinematic movie-recap script in third-person storytelling (Narrator, strictly Male), seamlessly switching to dubbed character dialogue when key characters speak on screen.';
  }
}

function getDefaultVoice(gender: string, index: number): string {
  if (gender === 'Female') {
    const female = ['Kore', 'Zephyr'];
    return female[index % female.length];
  }
  const male = ['Charon', 'Fenrir', 'Puck'];
  return male[index % male.length];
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
          ? `The video total duration is approximately ${durationHint.toFixed(1)} seconds.`
          : 'Analyze the video from 0.0 seconds through the very end.';

      const prompt = [
        `Analyze this video thoroughly from start to finish (both visual frames/actions and spoken audio/dialogue).`,
        durationNote,
        `Target translation language: ${targetLanguage}.`,
        `Recap & dubbing directive: ${getToneDirective(recapTone)}`,
        '',
        'Rules for the synchronized timeline script:',
        '1. Cover the entire video chronologically from start to end with non-overlapping startTime and endTime (in seconds).',
        '2. Use segmentType "narration" for main storytelling recap segments that describe scene actions, plot twists, and visual context. For ALL "narration" segments, speakerName MUST be "Narrator" and speakerGender MUST be "Male".',
        '3. Use segmentType "dialogue" whenever a specific character speaks important dialogue on-screen or in-scene. Identify a clear character name (e.g. "Elena", "Officer Ken", "Shopkeeper") and accurately determine their speakerGender ("Male" or "Female") from visual/vocal cues.',
        '4. Transcribe or summarize the original foreign-language speech (or "[Visual Action]" if silent) in originalDialogue.',
        `5. Write translatedText in natural, engaging ${targetLanguage} carefully paced so it can be spoken aloud within (endTime - startTime) seconds.`,
        '6. Provide an evocative emotionStyle (e.g. "Tense, hushed narrator", "Urgent whisper", "Excited exclamation") to guide Text-to-Speech delivery.',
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
              'You are an expert film recap writer, multimodal video analyst, and dubbing director. Output strictly valid JSON matching the requested schema.',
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

      // Normalize and enforce single male narrator + character casting
      const rawChars = Array.isArray(parsed.characters) ? parsed.characters : [];
      const characterMap = new Map<
        string,
        { id: string; name: string; gender: 'Male' | 'Female'; description: string; voiceId: string }
      >();

      let maleIdx = 1; // offset from Charon narrator
      let femaleIdx = 0;

      for (const ch of rawChars) {
        const name = String(ch?.name || '').trim();
        if (!name || name.toLowerCase() === 'narrator') continue;
        const gender: 'Male' | 'Female' =
          String(ch?.gender).toLowerCase() === 'female' ? 'Female' : 'Male';
        const voiceId =
          gender === 'Female' ? getDefaultVoice('Female', femaleIdx++) : getDefaultVoice('Male', maleIdx++);
        characterMap.set(name.toLowerCase(), {
          id: crypto.randomUUID(),
          name,
          gender,
          description: String(ch?.description || 'Speaking character in scene'),
          voiceId,
        });
      }

      const rawSegments = Array.isArray(parsed.segments) ? parsed.segments : [];
      const normalizedSegments = rawSegments
        .map((seg: Record<string, unknown>, idx: number) => {
          const isDialogue = String(seg?.segmentType).toLowerCase() === 'dialogue';
          const rawStart = Math.max(0, Number(seg?.startTime ?? 0));
          const rawEnd = Math.max(rawStart + 0.8, Number(seg?.endTime ?? rawStart + 2.5));

          if (!isDialogue) {
            return {
              id: `seg-${idx + 1}-${crypto.randomUUID().slice(0, 6)}`,
              startTime: Number(rawStart.toFixed(2)),
              endTime: Number(rawEnd.toFixed(2)),
              segmentType: 'narration' as const,
              speakerName: 'Narrator',
              speakerGender: 'Male' as const,
              sceneVisual: String(seg?.sceneVisual || ''),
              originalDialogue: String(seg?.originalDialogue || '[Visual Action]'),
              translatedText: String(seg?.translatedText || ''),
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
            id: `seg-${idx + 1}-${crypto.randomUUID().slice(0, 6)}`,
            startTime: Number(rawStart.toFixed(2)),
            endTime: Number(rawEnd.toFixed(2)),
            segmentType: 'dialogue' as const,
            speakerName: mappedChar.name,
            speakerGender: mappedChar.gender,
            sceneVisual: String(seg?.sceneVisual || ''),
            originalDialogue: String(seg?.originalDialogue || ''),
            translatedText: String(seg?.translatedText || ''),
            emotionStyle: String(seg?.emotionStyle || 'Expressive natural character delivery'),
          };
        })
        .sort((a: { startTime: number }, b: { startTime: number }) => a.startTime - b.startTime);

      res.json({
        title: String(parsed.title || 'Untitled Video Recap'),
        detectedSourceLanguage: String(parsed.detectedSourceLanguage || 'Foreign Language'),
        synopsis: String(parsed.synopsis || ''),
        videoDurationSeconds:
          durationHint > 0 ? durationHint : Number(parsed.videoDurationSeconds || 0),
        characters: Array.from(characterMap.values()),
        segments: normalizedSegments,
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
      const { title, synopsis, sourceLanguage, targetLanguage, recapTone, segments } = req.body || {};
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
        `Adapt and translate this synchronized video recap script into ${targetLanguage.trim()}.`,
        `Source language context: ${String(sourceLanguage || 'Foreign Language')}.`,
        `Tone directive: ${getToneDirective(String(recapTone || 'movie-recap'))}`,
        `Current title: ${String(title || '')}`,
        `Current synopsis: ${String(synopsis || '')}`,
        '',
        'Preserve every segment id exactly. Ensure each translatedText fits naturally inside its (endTime - startTime) window when spoken aloud.',
        `Segments JSON:\n${JSON.stringify(compactInput)}`,
      ].join('\n');

      const response = await withModelFallback(ANALYSIS_MODELS, (model) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            systemInstruction:
              'You are an expert audiovisual translator and script adapter. Return strictly JSON matching the schema.',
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
