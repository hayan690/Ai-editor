import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = 3000;
const MODEL = 'gemini-4-hydrogen';

const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_FPS = new Set([24, 25, 30, 60]);
const EXPORT_ROOT = path.resolve(os.tmpdir(), 'avm-exports');
const SFX_CACHE_DIR = path.resolve(os.tmpdir(), 'avm-sfx-cache');
const FREESOUND_ID_RE = /^\d{1,12}$/;

interface ImageMatchInput {
  index: number;
  name: string;
  mimeType: string;
  base64: string;
}

interface TargetInput {
  number: number;
  text: string;
}

interface PromptInput {
  number: number;
  text: string;
}

interface SubtitleInput {
  line: number;
  startSec: number;
  endSec: number;
  text: string;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  profile?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  nb_frames?: string;
  start_time?: string;
  duration?: string;
  bit_rate?: string;
  sample_rate?: string;
  channels?: number;
}

interface FfprobeOutput {
  format?: {
    duration?: string;
    size?: string;
  };
  streams?: FfprobeStream[];
}

function parseRationalFps(rateStr?: string): number {
  if (!rateStr) return 0;
  const parts = rateStr.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return den > 0 ? Math.round((num / den) * 1000) / 1000 : 0;
  }
  const n = Number(rateStr);
  return Number.isFinite(n) ? n : 0;
}

async function inspectMp4File(filePath: string) {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { maxBuffer: 10 * 1024 * 1024 }
  );
  const parsed = JSON.parse(stdout) as FfprobeOutput;
  const streams = parsed.streams || [];
  const v = streams.find((s) => s.codec_type === 'video');
  const a = streams.find((s) => s.codec_type === 'audio');
  if (!v) {
    throw new Error('Exported file has no video stream.');
  }

  const stat = await fsp.stat(filePath);
  const fpsStr = v.avg_frame_rate || v.r_frame_rate || '30/1';
  const fps = parseRationalFps(fpsStr) || 30;
  const vStartMs = Math.round(Number(v.start_time || 0) * 10000) / 10;
  const vDurationMs = Math.round(Number(v.duration || parsed.format?.duration || 0) * 1000);
  const aStartMs = a ? Math.round(Number(a.start_time || 0) * 10000) / 10 : 0;
  const aDurationMs = a ? Math.round(Number(a.duration || parsed.format?.duration || 0) * 1000) : 0;
  const avStartOffsetMs = a ? Math.round((vStartMs - aStartMs) * 10) / 10 : 0;
  const avDurationDiffMs = a ? vDurationMs - aDurationMs : 0;
  const frameToleranceMs = Math.ceil(1000 / fps) + 15;

  return {
    sizeBytes: Number(parsed.format?.size || stat.size),
    formatDurationMs: Math.round(Number(parsed.format?.duration || 0) * 1000),
    video: {
      codec: v.codec_name || 'unknown',
      profile: v.profile || '',
      width: v.width || 0,
      height: v.height || 0,
      fpsStr,
      fps,
      frameCount: Number(v.nb_frames || 0),
      startTimeMs: vStartMs,
      durationMs: vDurationMs,
      bitrateKbps: Math.round(Number(v.bit_rate || 0) / 1000),
    },
    audio: a
      ? {
          codec: a.codec_name || 'unknown',
          sampleRate: Number(a.sample_rate || 0),
          channels: a.channels || 0,
          startTimeMs: aStartMs,
          durationMs: aDurationMs,
          bitrateKbps: Math.round(Number(a.bit_rate || 0) / 1000),
        }
      : null,
    avStartOffsetMs,
    avDurationDiffMs,
    syncStatus:
      Math.abs(avStartOffsetMs) <= 20 && Math.abs(avDurationDiffMs) <= frameToleranceMs
        ? ('exact' as const)
        : ('warning' as const),
  };
}

function resolveSessionDir(sessionId: string): string {
  if (!UUID_RE.test(sessionId)) {
    throw Object.assign(new Error('Invalid export session ID.'), { status: 400 });
  }
  const resolved = path.resolve(EXPORT_ROOT, sessionId);
  if (!resolved.startsWith(EXPORT_ROOT + path.sep)) {
    throw Object.assign(new Error('Invalid session path.'), { status: 400 });
  }
  return resolved;
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    const err = new Error(
      'GEMINI_API_KEY is not configured. Add your Gemini API key in Settings > Secrets.'
    ) as Error & { status?: number };
    err.status = 503;
    throw err;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractErrorStatus(err: unknown): number {
  if (typeof err === 'object' && err !== null) {
    const rec = err as { status?: number; statusCode?: number; code?: number; message?: string };
    if (typeof rec.status === 'number' && rec.status >= 400) return rec.status;
    if (typeof rec.statusCode === 'number' && rec.statusCode >= 400) return rec.statusCode;
    const msg = String(rec.message || '');
    if (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('429')) return 429;
    if (msg.includes('PERMISSION_DENIED') || msg.includes('403')) return 403;
    if (msg.includes('API_KEY_INVALID') || msg.includes('400')) return 400;
    if (msg.includes('NOT_FOUND') || msg.includes('404')) return 404;
    if (msg.includes('UNAVAILABLE') || msg.includes('503')) return 503;
  }
  return 500;
}

function friendlyGeminiError(err: unknown): { status: number; message: string } {
  const status = extractErrorStatus(err);
  const raw = err instanceof Error ? err.message : String(err);
  if (status === 503 && raw.includes('GEMINI_API_KEY')) {
    return { status: 503, message: raw };
  }
  if (status === 400 && raw.includes('API_KEY_INVALID')) {
    return {
      status: 400,
      message: 'The Gemini API key is invalid. Check your key in Settings > Secrets.',
    };
  }
  if (status === 403) {
    return {
      status: 403,
      message: 'Gemini API permission denied. Check your API key in Settings > Secrets.',
    };
  }
  if (status === 429) {
    return {
      status: 429,
      message: 'Gemini rate limit or quota reached. Wait a moment and press Resume / Retry.',
    };
  }
  if (status === 404) {
    return {
      status: 404,
      message: `Gemini model "${MODEL}" was not found or is unavailable.`,
    };
  }
  if (status === 503) {
    return {
      status: 503,
      message:
        'Gemini is temporarily experiencing high demand. Finished matches were kept—wait a moment and press Resume / Retry.',
    };
  }
  return {
    status,
    message: raw || 'Gemini request failed. Finished matches were kept—try retrying.',
  };
}

async function withRetries<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = extractErrorStatus(err);
      const retryable =
        status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      await sleep(700 * Math.pow(2, attempt - 1));
    }
  }
  throw lastErr;
}

function clampConfidence(val: unknown): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function sanitizeBase64(raw: string): string {
  const idx = raw.indexOf('base64,');
  return idx >= 0 ? raw.slice(idx + 7).trim() : raw.trim();
}

async function createServer() {
  await fsp.mkdir(EXPORT_ROOT, { recursive: true });
  await fsp.mkdir(SFX_CACHE_DIR, { recursive: true });
  const app = express();
  app.use(express.json({ limit: '25mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    const key = process.env.GEMINI_API_KEY?.trim();
    const fsKey = process.env.FREESOUND_API_KEY?.trim();
    res.json({
      ok: true,
      geminiConfigured: Boolean(key && key !== 'MY_GEMINI_API_KEY'),
      freesoundConfigured: Boolean(fsKey && fsKey !== 'MY_FREESOUND_API_KEY'),
      model: MODEL,
    });
  });

  /* ---------- Step 1: Gemini Matching Routes ---------- */

  app.post('/api/ai/match-images', async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        images?: ImageMatchInput[];
        targets?: TargetInput[];
        mode?: 'prompts' | 'srt';
      };

      const images = Array.isArray(body?.images) ? body.images : [];
      const targets = Array.isArray(body?.targets) ? body.targets : [];
      const mode = body?.mode === 'srt' ? 'srt' : 'prompts';

      if (images.length === 0 || images.length > 12) {
        res.status(400).json({ error: 'Send between 1 and 12 images per batch.' });
        return;
      }
      if (targets.length === 0 || targets.length > 2000) {
        res.status(400).json({ error: 'Target list must contain between 1 and 2000 items.' });
        return;
      }

      const validTargetNumbers = new Set<number>();
      for (const t of targets) {
        if (Number.isInteger(t?.number) && t.number > 0) {
          validTargetNumbers.add(t.number);
        }
      }
      if (validTargetNumbers.size === 0) {
        res.status(400).json({ error: 'No valid target numbers supplied.' });
        return;
      }

      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
      const imageIndices = new Set<number>();

      for (const img of images) {
        if (
          !img ||
          !Number.isInteger(img.index) ||
          typeof img.base64 !== 'string' ||
          !ALLOWED_IMAGE_MIMES.has(img.mimeType)
        ) {
          res.status(400).json({ error: 'Invalid image payload in batch.' });
          return;
        }
        const cleaned = sanitizeBase64(img.base64);
        if (!cleaned) {
          res.status(400).json({ error: `Empty image data for image index ${img.index}.` });
          return;
        }
        imageIndices.add(img.index);
        const safeName = String(img.name || 'image').slice(0, 120);
        parts.push({
          text: `Image ${img.index} (filename hint only — do NOT rely on filename over visual content: "${safeName}"):`,
        });
        parts.push({
          inlineData: {
            mimeType: img.mimeType,
            data: cleaned,
          },
        });
      }

      const targetLines = targets
        .map((t) => `${t.number}. ${String(t.text || '').slice(0, 260)}`)
        .join('\n');

      const instruction =
        mode === 'prompts'
          ? `You are matching documentary visual frames to a numbered list of image-generation prompts.\n` +
            `LOOK carefully at every attached image (subjects, action, era, environment, props, mood, style) and match it to the exact prompt number in LIST by visual meaning.\n` +
            `Rules:\n` +
            `- Judge primarily by what the picture actually shows, NOT by keywords or file names.\n` +
            `- Multiple images may match the same prompt if they depict the same scene, or each image may match a distinct prompt.\n` +
            `- If an image does NOT clearly match any prompt in LIST, set matchedNumber to null and confidence to 0. Never force an unrelated match.\n` +
            `- Provide a calibrated confidence score from 0 to 100 (below 65 means doubtful/ambiguous) and a concise 5-12 word visual reason.\n` +
            `- Return exactly one entry for each attached imageIndex.\n\n` +
            `LIST OF NUMBERED PROMPTS:\n${targetLines}`
          : `You are matching documentary visual frames to a numbered list of narration subtitle lines.\n` +
            `LOOK carefully at every attached image and match it to the subtitle line number in LIST where that visual best belongs by meaning and metaphor.\n` +
            `Rules:\n` +
            `- Judge by visual meaning against the narration, NOT by file names.\n` +
            `- One image may cover several consecutive lines (pick the line where it should first appear), and multiple images can share a line.\n` +
            `- If an image does NOT belong anywhere in LIST, set matchedNumber to null and confidence to 0. Never force an unrelated match.\n` +
            `- Provide a calibrated confidence score from 0 to 100 (below 65 means doubtful) and a concise 5-12 word visual reason.\n` +
            `- Return exactly one entry for each attached imageIndex.\n\n` +
            `LIST OF SUBTITLE LINES:\n${targetLines}`;

      parts.push({ text: instruction });

      const ai = getGeminiClient();
      const response = await withRetries(() =>
        ai.models.generateContent({
          model: MODEL,
          contents: { parts },
          config: {
            systemInstruction:
              'You are a meticulous documentary picture editor. Return only valid JSON matching the schema.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  imageIndex: {
                    type: Type.INTEGER,
                    description: 'The exact imageIndex number given for the image.',
                  },
                  matchedNumber: {
                    type: Type.INTEGER,
                    nullable: true,
                    description:
                      'The matched prompt or subtitle number from LIST, or null if unrelated.',
                  },
                  confidence: {
                    type: Type.INTEGER,
                    description: 'Confidence score from 0 to 100.',
                  },
                  reason: {
                    type: Type.STRING,
                    description: 'Short 5-12 word explanation of what was seen in the image.',
                  },
                },
                required: ['imageIndex', 'matchedNumber', 'confidence', 'reason'],
              },
            },
          },
        })
      );

      const rawText = (response.text ?? '[]').trim();
      const parsed = JSON.parse(rawText) as Array<{
        imageIndex?: number;
        matchedNumber?: number | null;
        confidence?: number;
        reason?: string;
      }>;

      const results = (Array.isArray(parsed) ? parsed : [])
        .filter(
          (item) => Number.isInteger(item?.imageIndex) && imageIndices.has(item.imageIndex as number)
        )
        .map((item) => {
          const candidate =
            typeof item.matchedNumber === 'number' && Number.isInteger(item.matchedNumber)
              ? item.matchedNumber
              : null;
          const matchedNumber =
            candidate !== null && validTargetNumbers.has(candidate) ? candidate : null;
          return {
            imageIndex: item.imageIndex as number,
            matchedNumber,
            confidence: matchedNumber !== null ? clampConfidence(item.confidence) : 0,
            reason: String(item.reason || '').slice(0, 160),
          };
        });

      res.json({ results });
    } catch (err) {
      const { status, message } = friendlyGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/ai/match-prompts-to-srt', async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        prompts?: PromptInput[];
        subtitles?: SubtitleInput[];
      };

      const prompts = Array.isArray(body?.prompts) ? body.prompts : [];
      const subtitles = Array.isArray(body?.subtitles) ? body.subtitles : [];

      if (prompts.length === 0 || prompts.length > 100) {
        res.status(400).json({ error: 'Send between 1 and 100 prompts per request.' });
        return;
      }
      if (subtitles.length === 0 || subtitles.length > 5000) {
        res.status(400).json({ error: 'Subtitles list must contain between 1 and 5000 lines.' });
        return;
      }

      const validPromptNums = new Set(
        prompts.map((p) => p.number).filter((n) => Number.isInteger(n) && n > 0)
      );
      const validSrtLines = new Set(
        subtitles.map((s) => s.line).filter((n) => Number.isInteger(n) && n > 0)
      );

      const promptBlock = prompts
        .map((p) => `${p.number}. ${String(p.text || '').slice(0, 320)}`)
        .join('\n');
      const subtitleBlock = subtitles
        .map(
          (s) =>
            `${s.line}. [${Number(s.startSec).toFixed(1)}s–${Number(s.endSec).toFixed(1)}s] ${String(
              s.text || ''
            ).slice(0, 220)}`
        )
        .join('\n');

      const instruction =
        `You are aligning documentary image prompts to narration SRT subtitle lines.\n` +
        `For each prompt in PROMPTS, determine the SRT line number in SUBTITLES where that visual should FIRST appear, judged by narrative meaning, imagery, and context (not merely exact word matching).\n` +
        `Rules:\n` +
        `- One image prompt may cover multiple consecutive subtitle lines (so subsequent prompts skip ahead to later lines).\n` +
        `- Conversely, one narration line or moment may use several consecutive prompts/images (multiple prompts can map to the same SRT line).\n` +
        `- The documentary generally flows forward in chronological story order, though always verify semantic meaning.\n` +
        `- If no subtitle line fits a prompt, set srtLine to null and confidence to 0.\n` +
        `- Return a calibrated confidence score 0-100 (< 65 means doubtful) and a short reason.\n\n` +
        `PROMPTS:\n${promptBlock}\n\nSUBTITLES:\n${subtitleBlock}`;

      const ai = getGeminiClient();
      const response = await withRetries(() =>
        ai.models.generateContent({
          model: MODEL,
          contents: instruction,
          config: {
            systemInstruction:
              'You are a documentary story editor aligning visual prompts to spoken narration. Return only valid JSON matching the schema.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  promptNumber: {
                    type: Type.INTEGER,
                    description: 'The prompt number from PROMPTS.',
                  },
                  srtLine: {
                    type: Type.INTEGER,
                    nullable: true,
                    description:
                      'The SRT subtitle line number where this prompt should first appear, or null.',
                  },
                  confidence: {
                    type: Type.INTEGER,
                    description: 'Confidence score from 0 to 100.',
                  },
                  reason: {
                    type: Type.STRING,
                    description: 'Short 5-12 word reason linking the prompt meaning to the narration.',
                  },
                },
                required: ['promptNumber', 'srtLine', 'confidence', 'reason'],
              },
            },
          },
        })
      );

      const rawText = (response.text ?? '[]').trim();
      const parsed = JSON.parse(rawText) as Array<{
        promptNumber?: number;
        srtLine?: number | null;
        confidence?: number;
        reason?: string;
      }>;

      const results = (Array.isArray(parsed) ? parsed : [])
        .filter(
          (item) =>
            Number.isInteger(item?.promptNumber) && validPromptNums.has(item.promptNumber as number)
        )
        .map((item) => {
          const candidateLine =
            typeof item.srtLine === 'number' && Number.isInteger(item.srtLine) ? item.srtLine : null;
          const srtLine =
            candidateLine !== null && validSrtLines.has(candidateLine) ? candidateLine : null;
          return {
            promptNumber: item.promptNumber as number,
            srtLine,
            confidence: srtLine !== null ? clampConfidence(item.confidence) : 0,
            reason: String(item.reason || '').slice(0, 160),
          };
        });

      res.json({ results });
    } catch (err) {
      const { status, message } = friendlyGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  const ALLOWED_CAMERA_MOTIONS = new Set([
    'in',
    'out',
    'panLeft',
    'panRight',
    'panUp',
    'panDown',
    'kenBurns',
    'pushIn',
    'pullBack',
  ]);

  app.post('/api/ai/camera-plan', async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        clips?: Array<{
          clipId: string;
          name: string;
          mimeType: string;
          base64: string;
          narration?: string;
        }>;
        previousMotions?: string[];
      };

      const clips = Array.isArray(body?.clips) ? body.clips : [];
      const previousMotions = Array.isArray(body?.previousMotions)
        ? body.previousMotions.slice(-4).map((m) => String(m))
        : [];

      if (clips.length === 0 || clips.length > 8) {
        res.status(400).json({ error: 'Send between 1 and 8 clips per camera batch.' });
        return;
      }

      const validClipIds = new Set<string>();
      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];

      for (const clip of clips) {
        if (
          !clip ||
          typeof clip.clipId !== 'string' ||
          typeof clip.base64 !== 'string' ||
          !ALLOWED_IMAGE_MIMES.has(clip.mimeType)
        ) {
          res.status(400).json({ error: 'Invalid clip image payload for camera planning.' });
          return;
        }
        const cleaned = sanitizeBase64(clip.base64);
        if (!cleaned) {
          res.status(400).json({ error: `Empty image data for clip ${clip.clipId}.` });
          return;
        }
        validClipIds.add(clip.clipId);
        const safeName = String(clip.name || 'clip').slice(0, 100);
        const narration = String(clip.narration || '').slice(0, 200);
        parts.push({
          text: `Clip ID: "${clip.clipId}" (${safeName})${narration ? ` · Narration: "${narration}"` : ''}`,
        });
        parts.push({
          inlineData: {
            mimeType: clip.mimeType,
            data: cleaned,
          },
        });
      }

      const prevNote = previousMotions.length
        ? `Recent prior clip motions (avoid repeating the exact same move consecutively): ${previousMotions.join(', ')}.`
        : 'Start with an engaging documentary opening move.';

      const instruction =
        `You are a documentary cinematographer choosing tasteful, natural camera framing for each still image.\n` +
        `${prevNote}\n` +
        `For each Clip ID:\n` +
        `1. Locate the primary visual focal point (prefer human faces/eyes, central subject, architecture, or key object) as normalized coordinates focusX and focusY in [0.15, 0.85] (0.5, 0.5 is dead center).\n` +
        `2. Choose a documentary motion from: pushIn, pullBack, kenBurns, panLeft, panRight, panUp, panDown, in, out.\n` +
        `3. Vary motion across consecutive clips so the sequence never feels repetitive.\n` +
        `4. Choose gentle documentary zoom values startZoom and endZoom between 1.00 and 1.32.\n` +
        `5. Write a concise 5-12 word reason mentioning what subject/face was framed.\n`;

      parts.push({ text: instruction });

      const ai = getGeminiClient();
      const response = await withRetries(() =>
        ai.models.generateContent({
          model: MODEL,
          contents: { parts },
          config: {
            systemInstruction:
              'You are an experienced documentary director of photography. Return only valid JSON matching the schema.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  clipId: { type: Type.STRING },
                  motion: {
                    type: Type.STRING,
                    description:
                      'One of: pushIn, pullBack, kenBurns, panLeft, panRight, panUp, panDown, in, out',
                  },
                  focusX: {
                    type: Type.NUMBER,
                    description: 'Normalized horizontal focus coordinate (0.15 to 0.85).',
                  },
                  focusY: {
                    type: Type.NUMBER,
                    description: 'Normalized vertical focus coordinate (0.15 to 0.85).',
                  },
                  startZoom: {
                    type: Type.NUMBER,
                    description: 'Starting zoom multiplier between 1.0 and 1.32.',
                  },
                  endZoom: {
                    type: Type.NUMBER,
                    description: 'Ending zoom multiplier between 1.0 and 1.32.',
                  },
                  reason: {
                    type: Type.STRING,
                    description: 'Concise 5-12 word explanation of the focal subject and move.',
                  },
                },
                required: ['clipId', 'motion', 'focusX', 'focusY', 'startZoom', 'endZoom', 'reason'],
              },
            },
          },
        })
      );

      const rawText = (response.text ?? '[]').trim();
      const parsed = JSON.parse(rawText) as Array<{
        clipId?: string;
        motion?: string;
        focusX?: number;
        focusY?: number;
        startZoom?: number;
        endZoom?: number;
        reason?: string;
      }>;

      const clamp = (v: unknown, min: number, max: number, fallback: number) => {
        const n = typeof v === 'number' ? v : Number(v);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, Math.round(n * 1000) / 1000));
      };

      const results = (Array.isArray(parsed) ? parsed : [])
        .filter((item) => typeof item?.clipId === 'string' && validClipIds.has(item.clipId))
        .map((item) => ({
          clipId: item.clipId as string,
          motion: ALLOWED_CAMERA_MOTIONS.has(String(item.motion)) ? String(item.motion) : 'pushIn',
          focusX: clamp(item.focusX, 0.15, 0.85, 0.5),
          focusY: clamp(item.focusY, 0.15, 0.85, 0.45),
          startZoom: clamp(item.startZoom, 1.0, 1.32, 1.02),
          endZoom: clamp(item.endZoom, 1.0, 1.32, 1.2),
          reason: String(item.reason || 'Framed main subject').slice(0, 160),
        }));

      res.json({ results });
    } catch (err) {
      const { status, message } = friendlyGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  /* ---------- Step 5: Selective AI SFX Suggestions & Freesound Official API Proxy ---------- */

  app.post('/api/ai/suggest-sfx', async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        clips?: Array<{
          clipId: string;
          index: number;
          name: string;
          mimeType: string;
          base64: string;
          narration?: string;
        }>;
        availableBuiltIns?: string[];
      };

      const clips = Array.isArray(body?.clips) ? body.clips : [];
      const builtIns = Array.isArray(body?.availableBuiltIns)
        ? body.availableBuiltIns.map((s) => String(s)).slice(0, 30)
        : ['Soft click', 'Whoosh', 'Pop', 'Click', 'Boom', 'Ding', 'Riser'];

      if (clips.length === 0 || clips.length > 10) {
        res.status(400).json({ error: 'Send between 1 and 10 clips per SFX suggestion batch.' });
        return;
      }

      const validClipIds = new Set<string>();
      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];

      for (const clip of clips) {
        if (
          !clip ||
          typeof clip.clipId !== 'string' ||
          typeof clip.base64 !== 'string' ||
          !ALLOWED_IMAGE_MIMES.has(clip.mimeType)
        ) {
          res.status(400).json({ error: 'Invalid clip image payload for SFX planning.' });
          return;
        }
        const cleaned = sanitizeBase64(clip.base64);
        if (!cleaned) {
          res.status(400).json({ error: `Empty image data for clip ${clip.clipId}.` });
          return;
        }
        validClipIds.add(clip.clipId);
        const safeName = String(clip.name || 'clip').slice(0, 100);
        const narration = String(clip.narration || '').slice(0, 220);
        parts.push({
          text: `Clip #${Number(clip.index) + 1} ID: "${clip.clipId}" (${safeName})${
            narration ? ` · Narration: "${narration}"` : ''
          }`,
        });
        parts.push({
          inlineData: {
            mimeType: clip.mimeType,
            data: cleaned,
          },
        });
      }

      const instruction =
        `You are a restrained documentary sound designer.\n` +
        `Inspect each clip image and narration line. Choose sound effects ONLY for moments where audio punctuation genuinely strengthens storytelling or matches visible action (aim for ~20–40% of clips; set shouldAdd=false on quiet/neutral clips and clip #1 unless essential — NEVER add sound to every image).\n` +
        `Available built-in/loaded sounds: ${builtIns.join(', ')}.\n` +
        `For each Clip ID return:\n` +
        `- shouldAdd: boolean (true only when warranted)\n` +
        `- query: short 1–3 word Freesound search query describing the ideal real-world SFX (e.g., "paper flip", "camera shutter", "crowd murmur", "thunder rumble", "keyboard typing", "cinematic whoosh")\n` +
        `- builtInName: pick the best matching name from [${builtIns.join(', ')}] as fallback\n` +
        `- offsetRatio: number in [0, 0.4] when within the clip the SFX should start (0 = cut point)\n` +
        `- volume: subtle documentary level between 0.14 and 0.48\n` +
        `- reason: concise 5–12 word reason why this moment fits or stays silent.`;

      parts.push({ text: instruction });

      const ai = getGeminiClient();
      const response = await withRetries(() =>
        ai.models.generateContent({
          model: MODEL,
          contents: { parts },
          config: {
            systemInstruction:
              'You are a documentary sound editor. Return only valid JSON matching the schema.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  clipId: { type: Type.STRING },
                  shouldAdd: { type: Type.BOOLEAN },
                  query: { type: Type.STRING },
                  builtInName: { type: Type.STRING },
                  offsetRatio: { type: Type.NUMBER },
                  volume: { type: Type.NUMBER },
                  reason: { type: Type.STRING },
                },
                required: ['clipId', 'shouldAdd', 'query', 'builtInName', 'offsetRatio', 'volume', 'reason'],
              },
            },
          },
        })
      );

      const rawText = (response.text ?? '[]').trim();
      const parsed = JSON.parse(rawText) as Array<{
        clipId?: string;
        shouldAdd?: boolean;
        query?: string;
        builtInName?: string;
        offsetRatio?: number;
        volume?: number;
        reason?: string;
      }>;

      const builtInSet = new Set(builtIns);
      const clamp = (v: unknown, min: number, max: number, fallback: number) => {
        const n = typeof v === 'number' ? v : Number(v);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, Math.round(n * 100) / 100));
      };

      const results = (Array.isArray(parsed) ? parsed : [])
        .filter((item) => typeof item?.clipId === 'string' && validClipIds.has(item.clipId))
        .map((item) => ({
          clipId: item.clipId as string,
          shouldAdd: Boolean(item.shouldAdd),
          query: String(item.query || 'subtle whoosh').slice(0, 60),
          builtInName: builtInSet.has(String(item.builtInName))
            ? String(item.builtInName)
            : builtIns[0] || 'Soft click',
          offsetRatio: clamp(item.offsetRatio, 0, 0.4, 0),
          volume: clamp(item.volume, 0.14, 0.48, 0.25),
          reason: String(item.reason || '').slice(0, 160),
        }));

      res.json({ results });
    } catch (err) {
      const { status, message } = friendlyGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  /* ---------- Step 6: AI Stickman & Motion Graphics Generator ---------- */

  const ALLOWED_GFX_KINDS = new Set([
    'stickman',
    'chart',
    'counter',
    'mapRoute',
    'timelineBar',
    'lowerThird',
    'chapterTitle',
    'arrowLabel',
  ]);
  const ALLOWED_STICKMAN_POSES = new Set([
    'idle',
    'walk',
    'run',
    'sit',
    'jump',
    'point',
    'wave',
    'present',
    'think',
    'celebrate',
    'worry',
    'type',
  ]);
  const ALLOWED_STICKMAN_EXPRESSIONS = new Set([
    'neutral',
    'happy',
    'worried',
    'surprised',
    'determined',
    'sad',
  ]);
  const ALLOWED_STICKMAN_PROPS = new Set([
    'wallet',
    'money_flying',
    'chart_falling',
    'chart_rising',
    'laptop',
    'briefcase',
    'megaphone',
    'lightbulb',
    'clock',
    'magnifying_glass',
    'contract',
    'shield',
  ]);
  const ALLOWED_MOTION_BGS = new Set([
    'transparent',
    'whiteboard',
    'blueprint',
    'slate',
    'studio',
    'warmPaper',
    'office',
    'stage',
  ]);
  const ALLOWED_MOTION_ANIMS = new Set(['none', 'fade', 'pop', 'slideUp', 'draw']);
  const ALLOWED_MOTION_CAMS = new Set(['none', 'zoomIn', 'zoomOut', 'panLeft', 'panRight']);
  const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

  app.post('/api/ai/motion-graphics', async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        segments?: Array<{
          id: string;
          startMs: number;
          endMs: number;
          text: string;
        }>;
        verifiedDataNotes?: string;
      };

      const segments = Array.isArray(body?.segments) ? body.segments : [];
      if (segments.length === 0 || segments.length > 12) {
        res.status(400).json({ error: 'Send between 1 and 12 narration segments per request.' });
        return;
      }

      const validSegments = new Map<string, { startMs: number; endMs: number; text: string }>();
      const lines: string[] = [];
      for (const seg of segments) {
        if (!seg || typeof seg.id !== 'string' || !seg.id.trim()) {
          res.status(400).json({ error: 'Each segment must include a valid string id.' });
          return;
        }
        const sMs = Math.max(0, Math.round(Number(seg.startMs) || 0));
        const eMs = Math.max(sMs + 500, Math.round(Number(seg.endMs) || sMs + 2500));
        const txt = String(seg.text || '').trim().slice(0, 280);
        if (!txt) continue;
        validSegments.set(seg.id, { startMs: sMs, endMs: eMs, text: txt });
        lines.push(`- ID "${seg.id}" [${(sMs / 1000).toFixed(1)}s–${(eMs / 1000).toFixed(1)}s]: "${txt}"`);
      }

      if (validSegments.size === 0) {
        res.status(400).json({ error: 'No non-empty narration text found in segments.' });
        return;
      }

      const verifiedNotes = String(body?.verifiedDataNotes || '').trim().slice(0, 1200);
      const instruction =
        `You are a documentary motion-graphics & stickman storyboard director.\n` +
        `Review each narration segment and select ONLY ~25% to 50% of segments where an animated graphic or stickman scene genuinely clarifies the story (leave neutral lines with shouldAdd=false so the screen never feels cluttered).\n\n` +
        `Graphic kinds available:\n` +
        `- "stickman": Animated vector stickman scene with expressive characters (poses: idle, walk, run, sit, jump, point, wave, present, think, celebrate, worry, type; expressions: neutral, happy, worried, surprised, determined, sad) and visual props (wallet, money_flying, chart_falling, chart_rising, laptop, briefcase, megaphone, lightbulb, clock, magnifying_glass, contract, shield). Great for financial loss (worry + wallet + money_flying + chart_falling), ideas (think/present + lightbulb), work/tech (type + laptop), urgency, etc. Use background "transparent" to overlay on photos, or "whiteboard"/"slate"/"office"/"studio" for dedicated scenes.\n` +
        `- "lowerThird": Clean name/role or topic callout bar at the bottom.\n` +
        `- "chapterTitle": Section title card at major narrative shifts.\n` +
        `- "arrowLabel": Curved callout arrow pointing at a region (0.05..0.95) with short label.\n` +
        `- "counter": Animated big number counter.\n` +
        `- "chart": Bar or line chart.\n` +
        `- "timelineBar": Horizontal milestone timeline.\n` +
        `- "mapRoute": Schematic point-to-point route diagram (NO geopolitical borders).\n\n` +
        `CRITICAL ANTI-FABRICATION RULE:\n` +
        `- NEVER invent statistics, percentages, dollar figures, dates, or country borders.\n` +
        `- For "chart", "counter", "timelineBar", and "mapRoute": ONLY extract numbers/dates/places explicitly stated in the narration segment or USER VERIFIED DATA below. If you generate a chart/counter/timeline/mapRoute using illustrative placeholder values (or schematic positions), you MUST set unverified=true and explain why in unverifiedReason.\n` +
        `- For pure stickman scenes, lower thirds, chapter titles, and arrows without unverified factual claims, set unverified=false.\n\n` +
        (verifiedNotes ? `USER VERIFIED DATA / FACTS:\n${verifiedNotes}\n\n` : `USER VERIFIED DATA / FACTS: None provided.\n\n`) +
        `NARRATION SEGMENTS:\n${lines.join('\n')}`;

      const ai = getGeminiClient();
      const response = await withRetries(() =>
        ai.models.generateContent({
          model: MODEL,
          contents: instruction,
          config: {
            systemInstruction:
              'You are a careful documentary motion graphics director who never fabricates data or borders. Return valid JSON matching the schema.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  segmentId: { type: Type.STRING },
                  shouldAdd: { type: Type.BOOLEAN },
                  kind: {
                    type: Type.STRING,
                    description:
                      'One of: stickman, chart, counter, mapRoute, timelineBar, lowerThird, chapterTitle, arrowLabel',
                  },
                  title: { type: Type.STRING },
                  opacity: { type: Type.NUMBER },
                  enterAnim: { type: Type.STRING },
                  exitAnim: { type: Type.STRING },
                  unverified: { type: Type.BOOLEAN },
                  unverifiedReason: { type: Type.STRING, nullable: true },
                  stickman: {
                    type: Type.OBJECT,
                    nullable: true,
                    properties: {
                      background: { type: Type.STRING },
                      cameraMove: { type: Type.STRING },
                      sceneLabel: { type: Type.STRING, nullable: true },
                      characters: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            label: { type: Type.STRING, nullable: true },
                            pose: { type: Type.STRING },
                            expression: { type: Type.STRING },
                            x: { type: Type.NUMBER },
                            y: { type: Type.NUMBER },
                            scale: { type: Type.NUMBER },
                            facing: { type: Type.STRING },
                            color: { type: Type.STRING },
                            hasTie: { type: Type.BOOLEAN, nullable: true },
                            hasHat: { type: Type.BOOLEAN, nullable: true },
                            speechText: { type: Type.STRING, nullable: true },
                          },
                          required: ['pose', 'expression', 'x', 'y', 'scale', 'facing', 'color'],
                        },
                      },
                      props: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            type: { type: Type.STRING },
                            x: { type: Type.NUMBER },
                            y: { type: Type.NUMBER },
                            scale: { type: Type.NUMBER },
                            label: { type: Type.STRING, nullable: true },
                          },
                          required: ['type', 'x', 'y', 'scale'],
                        },
                      },
                    },
                    required: ['background', 'cameraMove', 'characters', 'props'],
                  },
                  chart: {
                    type: Type.OBJECT,
                    nullable: true,
                    properties: {
                      variant: { type: Type.STRING },
                      heading: { type: Type.STRING },
                      unit: { type: Type.STRING },
                      accentColor: { type: Type.STRING },
                      background: { type: Type.STRING },
                      items: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            label: { type: Type.STRING },
                            value: { type: Type.NUMBER },
                          },
                          required: ['label', 'value'],
                        },
                      },
                    },
                    required: ['variant', 'heading', 'unit', 'accentColor', 'background', 'items'],
                  },
                  counter: {
                    type: Type.OBJECT,
                    nullable: true,
                    properties: {
                      heading: { type: Type.STRING },
                      startValue: { type: Type.NUMBER },
                      endValue: { type: Type.NUMBER },
                      prefix: { type: Type.STRING },
                      suffix: { type: Type.STRING },
                      decimals: { type: Type.INTEGER },
                      subtext: { type: Type.STRING },
                      accentColor: { type: Type.STRING },
                      background: { type: Type.STRING },
                    },
                    required: [
                      'heading',
                      'startValue',
                      'endValue',
                      'prefix',
                      'suffix',
                      'decimals',
                      'subtext',
                      'accentColor',
                      'background',
                    ],
                  },
                  mapRoute: {
                    type: Type.OBJECT,
                    nullable: true,
                    properties: {
                      heading: { type: Type.STRING },
                      note: { type: Type.STRING },
                      accentColor: { type: Type.STRING },
                      background: { type: Type.STRING },
                      waypoints: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            x: { type: Type.NUMBER },
                            y: { type: Type.NUMBER },
                            label: { type: Type.STRING },
                          },
                          required: ['x', 'y', 'label'],
                        },
                      },
                    },
                    required: ['heading', 'note', 'accentColor', 'background', 'waypoints'],
                  },
                  timelineBar: {
                    type: Type.OBJECT,
                    nullable: true,
                    properties: {
                      heading: { type: Type.STRING },
                      accentColor: { type: Type.STRING },
                      background: { type: Type.STRING },
                      events: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            dateLabel: { type: Type.STRING },
                            label: { type: Type.STRING },
                          },
                          required: ['dateLabel', 'label'],
                        },
                      },
                    },
                    required: ['heading', 'accentColor', 'background', 'events'],
                  },
                  lowerThird: {
                    type: Type.OBJECT,
                    nullable: true,
                    properties: {
                      headline: { type: Type.STRING },
                      subheadline: { type: Type.STRING },
                      accentColor: { type: Type.STRING },
                      align: { type: Type.STRING },
                    },
                    required: ['headline', 'subheadline', 'accentColor', 'align'],
                  },
                  chapterTitle: {
                    type: Type.OBJECT,
                    nullable: true,
                    properties: {
                      kicker: { type: Type.STRING },
                      heading: { type: Type.STRING },
                      subtitle: { type: Type.STRING },
                      accentColor: { type: Type.STRING },
                      background: { type: Type.STRING },
                    },
                    required: ['kicker', 'heading', 'subtitle', 'accentColor', 'background'],
                  },
                  arrowLabel: {
                    type: Type.OBJECT,
                    nullable: true,
                    properties: {
                      label: { type: Type.STRING },
                      fromX: { type: Type.NUMBER },
                      fromY: { type: Type.NUMBER },
                      toX: { type: Type.NUMBER },
                      toY: { type: Type.NUMBER },
                      color: { type: Type.STRING },
                      strokeWidth: { type: Type.NUMBER },
                    },
                    required: ['label', 'fromX', 'fromY', 'toX', 'toY', 'color', 'strokeWidth'],
                  },
                },
                required: [
                  'segmentId',
                  'shouldAdd',
                  'kind',
                  'title',
                  'opacity',
                  'enterAnim',
                  'exitAnim',
                  'unverified',
                ],
              },
            },
          },
        })
      );

      const rawText = (response.text ?? '[]').trim();
      const parsed = JSON.parse(rawText) as Array<Record<string, unknown>>;

      const clamp = (v: unknown, min: number, max: number, fallback: number) => {
        const n = typeof v === 'number' ? v : Number(v);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, Math.round(n * 1000) / 1000));
      };
      const pickColor = (v: unknown, fallback: string) =>
        typeof v === 'string' && HEX_COLOR_RE.test(v.trim()) ? v.trim() : fallback;
      const pickBg = (v: unknown, fallback: string) =>
        ALLOWED_MOTION_BGS.has(String(v)) ? String(v) : fallback;

      const results = (Array.isArray(parsed) ? parsed : [])
        .filter((item) => typeof item?.segmentId === 'string' && validSegments.has(item.segmentId))
        .map((item) => {
          const segId = String(item.segmentId);
          const segMeta = validSegments.get(segId)!;
          const shouldAdd = Boolean(item.shouldAdd);
          const kind = ALLOWED_GFX_KINDS.has(String(item.kind)) ? String(item.kind) : 'stickman';
          const title = String(item.title || 'Motion Graphic').slice(0, 80);
          const opacity = clamp(item.opacity, 0.25, 1, 0.96);
          const enterAnim = ALLOWED_MOTION_ANIMS.has(String(item.enterAnim))
            ? String(item.enterAnim)
            : 'fade';
          const exitAnim = ALLOWED_MOTION_ANIMS.has(String(item.exitAnim))
            ? String(item.exitAnim)
            : 'fade';
          const dataBasedKind =
            kind === 'chart' || kind === 'counter' || kind === 'timelineBar' || kind === 'mapRoute';
          const unverified = Boolean(item.unverified) || (dataBasedKind && !verifiedNotes && item.unverified !== false);
          const unverifiedReason = item.unverifiedReason
            ? String(item.unverifiedReason).slice(0, 160)
            : unverified
              ? 'Verify figures or dates against your source before final export.'
              : undefined;

          const out: Record<string, unknown> = {
            segmentId: segId,
            startMs: segMeta.startMs,
            endMs: segMeta.endMs,
            shouldAdd,
            kind,
            title,
            opacity,
            enterAnim,
            exitAnim,
            unverified,
            unverifiedReason,
          };

          if (kind === 'stickman') {
            const rawSc = (item.stickman || {}) as Record<string, unknown>;
            const bg = pickBg(rawSc.background, 'whiteboard');
            const defaultCharColor = bg === 'whiteboard' || bg === 'warmPaper' ? '#1e293b' : '#f8fafc';
            const rawChars = Array.isArray(rawSc.characters) ? rawSc.characters.slice(0, 4) : [];
            const rawProps = Array.isArray(rawSc.props) ? rawSc.props.slice(0, 6) : [];
            out.stickman = {
              background: bg,
              cameraMove: ALLOWED_MOTION_CAMS.has(String(rawSc.cameraMove))
                ? String(rawSc.cameraMove)
                : 'none',
              sceneLabel: rawSc.sceneLabel ? String(rawSc.sceneLabel).slice(0, 60) : undefined,
              characters: (rawChars.length
                ? rawChars
                : [
                    {
                      label: 'Narrator',
                      pose: 'present',
                      expression: 'neutral',
                      x: 0.35,
                      y: 0.72,
                      scale: 1,
                      facing: 'right',
                      color: defaultCharColor,
                    },
                  ]
              ).map((ch: Record<string, unknown>) => ({
                label: ch.label ? String(ch.label).slice(0, 40) : undefined,
                pose: ALLOWED_STICKMAN_POSES.has(String(ch.pose)) ? String(ch.pose) : 'present',
                expression: ALLOWED_STICKMAN_EXPRESSIONS.has(String(ch.expression))
                  ? String(ch.expression)
                  : 'neutral',
                x: clamp(ch.x, 0.1, 0.9, 0.36),
                y: clamp(ch.y, 0.35, 0.92, 0.72),
                scale: clamp(ch.scale, 0.5, 2.0, 1),
                facing: ch.facing === 'left' ? 'left' : 'right',
                color: pickColor(ch.color, defaultCharColor),
                strokeWidth: 4,
                hasTie: Boolean(ch.hasTie),
                hasHat: Boolean(ch.hasHat),
                speechText: ch.speechText ? String(ch.speechText).slice(0, 48) : undefined,
              })),
              props: rawProps.map((pr: Record<string, unknown>) => ({
                type: ALLOWED_STICKMAN_PROPS.has(String(pr.type)) ? String(pr.type) : 'lightbulb',
                x: clamp(pr.x, 0.1, 0.9, 0.65),
                y: clamp(pr.y, 0.15, 0.85, 0.45),
                scale: clamp(pr.scale, 0.5, 2.0, 1),
                label: pr.label ? String(pr.label).slice(0, 32) : undefined,
              })),
            };
          } else if (kind === 'chart' && item.chart) {
            const raw = item.chart as Record<string, unknown>;
            const rawItems = Array.isArray(raw.items) ? raw.items.slice(0, 8) : [];
            out.chart = {
              variant: raw.variant === 'line' ? 'line' : 'bar',
              heading: String(raw.heading || title).slice(0, 70),
              unit: String(raw.unit || '').slice(0, 12),
              accentColor: pickColor(raw.accentColor, '#ffb224'),
              background: pickBg(raw.background, 'slate'),
              items: (rawItems.length
                ? rawItems
                : [
                    { label: 'Item A', value: 30 },
                    { label: 'Item B', value: 60 },
                  ]
              ).map((row: Record<string, unknown>) => ({
                label: String(row.label || 'Item').slice(0, 24),
                value: Number.isFinite(Number(row.value)) ? Number(row.value) : 0,
              })),
            };
          } else if (kind === 'counter' && item.counter) {
            const raw = item.counter as Record<string, unknown>;
            out.counter = {
              heading: String(raw.heading || title).slice(0, 60),
              startValue: Number.isFinite(Number(raw.startValue)) ? Number(raw.startValue) : 0,
              endValue: Number.isFinite(Number(raw.endValue)) ? Number(raw.endValue) : 100,
              prefix: String(raw.prefix || '').slice(0, 8),
              suffix: String(raw.suffix || '').slice(0, 12),
              decimals: Math.max(0, Math.min(3, Math.round(Number(raw.decimals) || 0))),
              subtext: String(raw.subtext || '').slice(0, 70),
              accentColor: pickColor(raw.accentColor, '#ffb224'),
              background: pickBg(raw.background, 'slate'),
            };
          } else if (kind === 'mapRoute' && item.mapRoute) {
            const raw = item.mapRoute as Record<string, unknown>;
            const rawWps = Array.isArray(raw.waypoints) ? raw.waypoints.slice(0, 6) : [];
            out.mapRoute = {
              heading: String(raw.heading || title).slice(0, 60),
              note: String(raw.note || 'Schematic route diagram (no borders drawn)').slice(0, 80),
              accentColor: pickColor(raw.accentColor, '#38bdf8'),
              background: pickBg(raw.background, 'blueprint'),
              waypoints: (rawWps.length >= 2
                ? rawWps
                : [
                    { x: 0.22, y: 0.62, label: 'Start' },
                    { x: 0.78, y: 0.42, label: 'Destination' },
                  ]
              ).map((wp: Record<string, unknown>) => ({
                x: clamp(wp.x, 0.08, 0.92, 0.5),
                y: clamp(wp.y, 0.2, 0.85, 0.5),
                label: String(wp.label || 'Stop').slice(0, 28),
              })),
            };
          } else if (kind === 'timelineBar' && item.timelineBar) {
            const raw = item.timelineBar as Record<string, unknown>;
            const rawEvs = Array.isArray(raw.events) ? raw.events.slice(0, 6) : [];
            out.timelineBar = {
              heading: String(raw.heading || title).slice(0, 60),
              accentColor: pickColor(raw.accentColor, '#ffb224'),
              background: pickBg(raw.background, 'slate'),
              events: (rawEvs.length
                ? rawEvs
                : [
                    { dateLabel: 'Step 1', label: 'Start' },
                    { dateLabel: 'Step 2', label: 'Shift' },
                  ]
              ).map((ev: Record<string, unknown>) => ({
                dateLabel: String(ev.dateLabel || 'Phase').slice(0, 20),
                label: String(ev.label || 'Event').slice(0, 32),
              })),
            };
          } else if (kind === 'lowerThird' && item.lowerThird) {
            const raw = item.lowerThird as Record<string, unknown>;
            out.lowerThird = {
              headline: String(raw.headline || title).slice(0, 56),
              subheadline: String(raw.subheadline || '').slice(0, 80),
              accentColor: pickColor(raw.accentColor, '#ffb224'),
              align: raw.align === 'right' ? 'right' : 'left',
            };
          } else if (kind === 'chapterTitle' && item.chapterTitle) {
            const raw = item.chapterTitle as Record<string, unknown>;
            out.chapterTitle = {
              kicker: String(raw.kicker || 'CHAPTER').slice(0, 32),
              heading: String(raw.heading || title).slice(0, 60),
              subtitle: String(raw.subtitle || '').slice(0, 80),
              accentColor: pickColor(raw.accentColor, '#ffb224'),
              background: pickBg(raw.background, 'studio'),
            };
          } else if (kind === 'arrowLabel' && item.arrowLabel) {
            const raw = item.arrowLabel as Record<string, unknown>;
            out.arrowLabel = {
              label: String(raw.label || title).slice(0, 40),
              fromX: clamp(raw.fromX, 0.08, 0.92, 0.28),
              fromY: clamp(raw.fromY, 0.08, 0.92, 0.34),
              toX: clamp(raw.toX, 0.08, 0.92, 0.54),
              toY: clamp(raw.toY, 0.08, 0.92, 0.52),
              color: pickColor(raw.color, '#ffb224'),
              strokeWidth: clamp(raw.strokeWidth, 2, 10, 4),
            };
          }

          return out;
        });

      res.json({ results });
    } catch (err) {
      const { status, message } = friendlyGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  function formatFreesoundLicense(licenseUrl: string): string {
    const low = licenseUrl.toLowerCase();
    if (low.includes('/publicdomain/zero/')) return 'CC0 1.0 Public Domain';
    if (low.includes('/licenses/by-nc/')) return 'CC BY-NC (Non-Commercial + Credit)';
    if (low.includes('/licenses/by/')) return 'CC BY (Attribution Required)';
    if (low.includes('sampling+')) return 'CC Sampling+';
    return 'Freesound Creative Commons';
  }

  function isTrustedFreesoundHttpsUrl(rawUrl: string): boolean {
    try {
      const u = new URL(rawUrl);
      return (
        u.protocol === 'https:' &&
        (u.hostname === 'freesound.org' || u.hostname.endsWith('.freesound.org'))
      );
    } catch {
      return false;
    }
  }

  app.get('/api/sfx/freesound-search', async (req: Request, res: Response) => {
    const fsKey = process.env.FREESOUND_API_KEY?.trim();
    if (!fsKey || fsKey === 'MY_FREESOUND_API_KEY') {
      res.status(503).json({
        configured: false,
        error:
          'FREESOUND_API_KEY is not set in server Secrets. Add it in AI Studio Settings > Secrets, or upload your own SFX files locally.',
      });
      return;
    }

    const q = String(req.query.q || '').trim().slice(0, 100);
    if (!q) {
      res.status(400).json({ error: 'Search query (q) is required.' });
      return;
    }

    try {
      const apiUrl =
        `https://freesound.org/apiv2/search/text/?query=${encodeURIComponent(q)}` +
        `&fields=id,name,duration,username,license,url,previews&page_size=12&filter=duration:%5B0.1%20TO%2015%5D`;
      const upstream = await fetch(apiUrl, {
        headers: { Authorization: `Token ${fsKey}` },
      });
      if (!upstream.ok) {
        const text = await upstream.text().catch(() => '');
        res.status(upstream.status).json({
          error: `Freesound API returned HTTP ${upstream.status}${text ? `: ${text.slice(0, 120)}` : ''}`,
        });
        return;
      }

      const data = (await upstream.json()) as {
        results?: Array<{
          id?: number;
          name?: string;
          duration?: number;
          username?: string;
          license?: string;
          url?: string;
          previews?: Record<string, string>;
        }>;
      };

      const results = (data.results || [])
        .filter((r) => typeof r.id === 'number' && (r.previews?.['preview-hq-mp3'] || r.previews?.['preview-lq-mp3']))
        .map((r) => {
          const id = Number(r.id);
          const name = String(r.name || `Freesound ${id}`).slice(0, 120);
          const author = String(r.username || 'Unknown').slice(0, 80);
          const licenseUrl = isTrustedFreesoundHttpsUrl(String(r.license || ''))
            ? String(r.license)
            : String(r.license || '').startsWith('https://creativecommons.org/')
              ? String(r.license)
              : 'https://freesound.org/help/faq/#licenses';
          const licenseName = formatFreesoundLicense(String(r.license || ''));
          const pageUrl = isTrustedFreesoundHttpsUrl(String(r.url || ''))
            ? String(r.url)
            : `https://freesound.org/s/${id}/`;
          return {
            id,
            name,
            durationSec: Math.round(Number(r.duration || 0) * 100) / 100,
            author,
            licenseName,
            licenseUrl,
            pageUrl,
            attribution: `"${name}" by ${author} (${licenseName}) · ${pageUrl}`,
          };
        });

      res.json({ results });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Freesound search request failed.',
      });
    }
  });

  app.get('/api/sfx/freesound-audio', async (req: Request, res: Response) => {
    const soundId = String(req.query.id || '').trim();
    if (!FREESOUND_ID_RE.test(soundId)) {
      res.status(400).json({ error: 'Valid numeric Freesound sound ID is required.' });
      return;
    }

    const cachedPath = path.resolve(SFX_CACHE_DIR, `${soundId}.mp3`);
    if (!cachedPath.startsWith(SFX_CACHE_DIR + path.sep)) {
      res.status(400).json({ error: 'Invalid cache path.' });
      return;
    }

    try {
      if (fs.existsSync(cachedPath)) {
        const cachedBytes = await fsp.readFile(cachedPath);
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('X-SFX-Cache', 'hit');
        res.send(cachedBytes);
        return;
      }

      const fsKey = process.env.FREESOUND_API_KEY?.trim();
      if (!fsKey || fsKey === 'MY_FREESOUND_API_KEY') {
        res.status(503).json({ error: 'FREESOUND_API_KEY is not configured on the server.' });
        return;
      }

      const metaResp = await fetch(
        `https://freesound.org/apiv2/sounds/${soundId}/?fields=id,name,username,license,url,previews`,
        { headers: { Authorization: `Token ${fsKey}` } }
      );
      if (!metaResp.ok) {
        res.status(metaResp.status).json({ error: `Freesound lookup failed (${metaResp.status}).` });
        return;
      }
      const meta = (await metaResp.json()) as { previews?: Record<string, string> };
      const previewUrl = meta.previews?.['preview-hq-mp3'] || meta.previews?.['preview-lq-mp3'] || '';
      if (!isTrustedFreesoundHttpsUrl(previewUrl)) {
        res.status(502).json({ error: 'Untrusted or missing Freesound preview URL.' });
        return;
      }

      const audioResp = await fetch(previewUrl);
      if (!audioResp.ok) {
        res.status(audioResp.status).json({ error: `Could not download Freesound preview (${audioResp.status}).` });
        return;
      }

      const arrayBuf = await audioResp.arrayBuffer();
      if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > 10 * 1024 * 1024) {
        res.status(413).json({ error: 'Freesound audio exceeded 10 MB safety limit or was empty.' });
        return;
      }

      const buf = Buffer.from(arrayBuf);
      await fsp.writeFile(cachedPath, buf);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('X-SFX-Cache', 'miss');
      res.send(buf);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Freesound audio proxy failed.',
      });
    }
  });

  /* ---------- Step 2: MP4 Sync Inspection & FFmpeg Constant-FPS Fallback ---------- */

  app.post(
    '/api/export/inspect-mp4',
    express.raw({ type: ['video/mp4', 'application/octet-stream'], limit: '300mb' }),
    async (req: Request, res: Response) => {
      const buf = req.body as Buffer;
      if (!Buffer.isBuffer(buf) || buf.length < 64) {
        res.status(400).json({ error: 'Valid MP4 binary body is required.' });
        return;
      }
      const tmpFile = path.resolve(EXPORT_ROOT, `inspect_${crypto.randomUUID()}.mp4`);
      try {
        await fsp.writeFile(tmpFile, buf);
        const report = await inspectMp4File(tmpFile);
        res.json(report);
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to inspect MP4 file.',
        });
      } finally {
        await fsp.rm(tmpFile, { force: true }).catch(() => {});
      }
    }
  );

  app.post('/api/export/session/start', async (_req: Request, res: Response) => {
    try {
      const sessionId = crypto.randomUUID();
      const dir = resolveSessionDir(sessionId);
      await fsp.mkdir(dir, { recursive: true });
      res.json({ sessionId });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Could not start export session.',
      });
    }
  });

  app.post(
    '/api/export/session/:id/frame/:frameIndex',
    express.raw({ type: ['image/jpeg', 'application/octet-stream'], limit: '15mb' }),
    async (req: Request, res: Response) => {
      try {
        const dir = resolveSessionDir(String(req.params.id));
        const frameIdx = Number(req.params.frameIndex);
        if (!Number.isInteger(frameIdx) || frameIdx < 0 || frameIdx > 500000) {
          res.status(400).json({ error: 'Invalid frame index.' });
          return;
        }
        const buf = req.body as Buffer;
        if (!Buffer.isBuffer(buf) || buf.length === 0) {
          res.status(400).json({ error: 'Empty frame buffer.' });
          return;
        }
        const frameName = `frame_${String(frameIdx).padStart(6, '0')}.jpg`;
        const framePath = path.resolve(dir, frameName);
        if (!framePath.startsWith(dir + path.sep)) {
          res.status(400).json({ error: 'Invalid frame path.' });
          return;
        }
        await fsp.writeFile(framePath, buf);
        res.json({ ok: true });
      } catch (err) {
        const status =
          typeof err === 'object' && err !== null && 'status' in err
            ? Number((err as { status: number }).status)
            : 500;
        res.status(status).json({
          error: err instanceof Error ? err.message : 'Failed to write frame.',
        });
      }
    }
  );

  app.post(
    '/api/export/session/:id/audio',
    express.raw({ type: ['audio/wav', 'application/octet-stream'], limit: '300mb' }),
    async (req: Request, res: Response) => {
      try {
        const dir = resolveSessionDir(String(req.params.id));
        const buf = req.body as Buffer;
        if (!Buffer.isBuffer(buf) || buf.length < 44) {
          res.status(400).json({ error: 'Valid WAV audio buffer is required.' });
          return;
        }
        const wavPath = path.resolve(dir, 'audio.wav');
        if (!wavPath.startsWith(dir + path.sep)) {
          res.status(400).json({ error: 'Invalid audio path.' });
          return;
        }
        await fsp.writeFile(wavPath, buf);
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to save audio.',
        });
      }
    }
  );

  app.post('/api/export/session/:id/finish', async (req: Request, res: Response) => {
    let dir = '';
    try {
      dir = resolveSessionDir(String(req.params.id));
      const fps = Number(req.body?.fps);
      if (!ALLOWED_FPS.has(fps)) {
        res.status(400).json({ error: 'FPS must be 24, 25, 30, or 60.' });
        return;
      }

      const framePattern = path.resolve(dir, 'frame_%06d.jpg');
      const audioPath = path.resolve(dir, 'audio.wav');
      const outPath = path.resolve(dir, 'output.mp4');
      if (!fs.existsSync(audioPath)) {
        res.status(400).json({ error: 'Audio track missing from export session.' });
        return;
      }

      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-framerate',
          String(fps),
          '-start_number',
          '0',
          '-i',
          framePattern,
          '-i',
          audioPath,
          '-c:v',
          'libx264',
          '-preset',
          'medium',
          '-crf',
          '18',
          '-pix_fmt',
          'yuv420p',
          '-r',
          String(fps),
          '-vsync',
          'cfr',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-movflags',
          '+faststart',
          outPath,
        ],
        { maxBuffer: 20 * 1024 * 1024 }
      );

      const mp4Data = await fsp.readFile(outPath);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Length', String(mp4Data.length));
      res.send(mp4Data);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'FFmpeg export failed.',
      });
    } finally {
      if (dir) {
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  });

  app.delete('/api/export/session/:id', async (req: Request, res: Response) => {
    try {
      const dir = resolveSessionDir(String(req.params.id));
      await fsp.rm(dir, { recursive: true, force: true });
      res.json({ ok: true });
    } catch {
      res.json({ ok: false });
    }
  });

  /* ---------- Step 7: AI Editing Assistant & Continuity ---------- */
  app.post('/api/ai/continuity-assist', async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        videoClips?: Array<{ id: string; startMs: number; endMs: number; in: string; out: string }>;
        cuesCount?: number;
        totalDurationMs?: number;
        hasVoice?: boolean;
        hasMusic?: boolean;
        hasGfx?: boolean;
      };

      const clips = Array.isArray(body?.videoClips) ? body.videoClips : [];
      const cuesCount = Number(body?.cuesCount) || 0;
      const totalDurationMs = Number(body?.totalDurationMs) || 5000;

      const ai = getGeminiClient();
      const prompt =
        `You are a professional documentary film editor and continuity supervisor.\n` +
        `Analyze the following documentary timeline metadata and generate 3 to 6 constructive continuity, pacing, or transition optimization suggestions.\n\n` +
        `Timeline details:\n` +
        `- Total duration: ${(totalDurationMs / 1000).toFixed(1)}s\n` +
        `- Subtitle cues: ${cuesCount}\n` +
        `- Video clips count: ${clips.length}\n` +
        `- Audio status: Voiceover=${Boolean(body?.hasVoice)}, Music=${Boolean(body?.hasMusic)}, Motion Graphics=${Boolean(body?.hasGfx)}\n` +
        `Clips: ${JSON.stringify(clips.slice(0, 20))}\n\n` +
        `Return a JSON object with:
        {
          "summary": "Short overall assessment string",
          "results": [
            {
              "id": "sug_1",
              "clipId": "optional matching video clip id",
              "severity": "info" | "warning" | "fix",
              "title": "Short title",
              "description": "Clear explanation",
              "suggestedAction": "addTransition" | "adjustTiming" | "fixAudio" | "addGfx",
              "patch": { "in": "dissolveWarm" }
            }
          ]
        }`;

      const response = await ai.models.generateContent({
        model: MODEL,
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              summary: { type: Type.STRING },
              results: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING },
                    clipId: { type: Type.STRING },
                    severity: { type: Type.STRING, enum: ['info', 'warning', 'fix'] },
                    title: { type: Type.STRING },
                    description: { type: Type.STRING },
                    suggestedAction: { type: Type.STRING },
                    patch: {
                      type: Type.OBJECT,
                      properties: {
                        in: { type: Type.STRING },
                        out: { type: Type.STRING },
                      },
                    },
                  },
                  required: ['id', 'severity', 'title', 'description'],
                },
              },
            },
            required: ['summary', 'results'],
          },
        },
      });

      const rawText = (response.text ?? '{}').trim();
      const parsed = JSON.parse(rawText) as { summary?: string; results?: Array<Record<string, unknown>> };
      res.json({
        summary: parsed.summary || 'Continuity analysis completed.',
        results: Array.isArray(parsed.results) ? parsed.results : [],
      });
    } catch (err) {
      const { status, message } = friendlyGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AI Documentary Video Studio listening on http://localhost:${PORT}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
