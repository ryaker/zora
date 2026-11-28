/**
 * transcribe_audio — speech to text with whisper.cpp, on this machine.
 *
 * #279: Rich asked for Zora to "actually do stuff", transcription first. The
 * default provider is Ollama, which has no speech model, and sending audio to a
 * metered API would put recordings of other people on someone else's server.
 * whisper.cpp runs locally (Metal on Apple Silicon), is free, and is one
 * `brew install whisper-cpp ffmpeg` away.
 *
 * Safety: the tool only reads. The input path goes through the same path
 * policy and sensitive-file list the Read tool does, checked here because
 * PolicyEngine's canUseTool only knows the built-in tools' argument names.
 * ffmpeg and whisper are run with execFile (no shell), and they write only into
 * a private temp directory that is removed afterwards.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CustomToolDefinition } from '../orchestrator/execution-loop.js';
import { matchesSensitivePath } from '../hooks/built-in/sensitive-file-guard.js';

const execFileAsync = promisify(execFile);

/** Two hours of audio transcribes well inside this on an M-series Mac. */
const TRANSCRIBE_TIMEOUT_MS = 60 * 60_000;
const MAX_TRANSCRIPT_CHARS = 200_000;

/** Where `zora-agent` docs tell you to put the model; any ggml-*.bin there works. */
export const DEFAULT_WHISPER_MODEL_DIR = path.join(os.homedir(), '.zora', 'models', 'whisper');
const PREFERRED_MODEL = 'ggml-large-v3-turbo-q5_0.bin';

export interface TranscribeToolOptions {
  /** Path policy check (PolicyEngine.validatePath). */
  validatePath: (absPath: string) => { allowed: boolean; reason?: string };
  /** whisper.cpp CLI. Default: $ZORA_WHISPER_BIN or `whisper-cli` on PATH. */
  whisperBin?: string;
  /** ggml model file. Default: $ZORA_WHISPER_MODEL, else a model in DEFAULT_WHISPER_MODEL_DIR. */
  modelPath?: string;
  /** ffmpeg binary. Default: $ZORA_FFMPEG_BIN or `ffmpeg` on PATH. */
  ffmpegBin?: string;
  /** Seam for tests. */
  run?: (file: string, args: string[], opts: { timeout: number; signal?: AbortSignal }) => Promise<{ stdout: string; stderr: string }>;
}

const SETUP_HINT =
  'Set up local transcription with: brew install whisper-cpp ffmpeg && mkdir -p ~/.zora/models/whisper && '
  + 'curl -L -o ~/.zora/models/whisper/ggml-large-v3-turbo-q5_0.bin '
  + 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin';

export function createTranscribeTool(opts: TranscribeToolOptions): CustomToolDefinition {
  const run = opts.run ?? (async (file, args, o) => {
    const { stdout, stderr } = await execFileAsync(file, args, { timeout: o.timeout, maxBuffer: 64 * 1024 * 1024, ...(o.signal ? { signal: o.signal } : {}) });
    return { stdout: String(stdout), stderr: String(stderr) };
  });

  return {
    name: 'transcribe_audio',
    description:
      'Transcribe a local audio or video file (m4a, mp3, wav, ogg, opus, flac, mp4, mov, webm…) to text, '
      + 'on this machine with whisper.cpp. Nothing is uploaded. To transcribe a file from Drive, Gmail or '
      + 'Slack, download it to a local path first. Returns the transcript text.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the audio or video file. ~ is allowed.' },
        language: { type: 'string', description: 'Spoken language as an ISO code such as "en" or "es". Default: detect automatically.' },
        timestamps: { type: 'boolean', description: 'Include [hh:mm:ss] timestamps per segment. Default false.' },
      },
      required: ['file_path'],
    },
    handler: async (input: Record<string, unknown>) => {
      const raw = input['file_path'];
      if (typeof raw !== 'string' || raw.trim() === '') throw new Error('file_path is required');
      const abs = path.resolve(raw.trim().replace(/^~(?=$|\/)/, os.homedir()));

      const sensitive = matchesSensitivePath(abs);
      if (sensitive) throw new Error(`Refusing to read ${raw}: it matches the sensitive-file list (${sensitive})`);
      const verdict = opts.validatePath(abs);
      if (!verdict.allowed) throw new Error(verdict.reason ?? `Path not permitted by policy: ${raw}`);

      const stat = await fs.stat(abs).catch(() => null);
      if (!stat?.isFile()) throw new Error(`No such file: ${raw}`);

      const language = typeof input['language'] === 'string' && /^[a-z]{2,3}$/i.test(input['language'])
        ? input['language'].toLowerCase()
        : 'auto';
      const timestamps = input['timestamps'] === true;

      const whisperBin = opts.whisperBin ?? process.env['ZORA_WHISPER_BIN'] ?? 'whisper-cli';
      const ffmpegBin = opts.ffmpegBin ?? process.env['ZORA_FFMPEG_BIN'] ?? 'ffmpeg';
      const modelPath = opts.modelPath ?? process.env['ZORA_WHISPER_MODEL'] ?? (await findModel(DEFAULT_WHISPER_MODEL_DIR));
      if (!modelPath) throw new Error(`No whisper model found in ${DEFAULT_WHISPER_MODEL_DIR}. ${SETUP_HINT}`);

      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-transcribe-'));
      try {
        const wav = path.join(tmp, 'audio.wav');
        // whisper.cpp wants 16 kHz mono PCM; ffmpeg handles every container
        // (Voice Memos .m4a, Zoom .mp4, WhatsApp .opus).
        await runOrExplain(run, ffmpegBin, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', abs, '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav]);
        const outBase = path.join(tmp, 'transcript');
        await runOrExplain(run, whisperBin, [
          '-m', modelPath,
          '-f', wav,
          '-l', language,
          '-otxt',
          '-of', outBase,
          '-np',
          ...(timestamps ? [] : ['-nt']),
        ]);
        let text = (await fs.readFile(`${outBase}.txt`, 'utf8')).trim();
        let truncated = false;
        if (text.length > MAX_TRANSCRIPT_CHARS) {
          text = text.slice(0, MAX_TRANSCRIPT_CHARS);
          truncated = true;
        }
        return { file: abs, model: path.basename(modelPath), language, text, ...(truncated ? { truncated: true } : {}) };
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    },
  };

  async function runOrExplain(r: NonNullable<TranscribeToolOptions['run']>, bin: string, args: string[]): Promise<void> {
    try {
      await r(bin, args, { timeout: TRANSCRIBE_TIMEOUT_MS });
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string };
      if (e.code === 'ENOENT') throw new Error(`'${bin}' is not installed. ${SETUP_HINT}`);
      const detail = (e.stderr ?? e.message ?? String(err)).toString().trim().split('\n').slice(-5).join('\n');
      throw new Error(`${path.basename(bin)} failed: ${detail}`);
    }
  }
}

async function findModel(dir: string): Promise<string | undefined> {
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  if (entries.includes(PREFERRED_MODEL)) return path.join(dir, PREFERRED_MODEL);
  const any = entries.filter((f) => /^ggml-.*\.bin$/.test(f)).sort()[0];
  return any ? path.join(dir, any) : undefined;
}
