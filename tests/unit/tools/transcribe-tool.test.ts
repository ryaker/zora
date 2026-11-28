/**
 * #279 — transcribe_audio: local whisper.cpp, path policy, no shell.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTranscribeTool } from '../../../src/tools/transcribe-tool.js';

let dir: string;
let audio: string;
let model: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zora-transcribe-test-'));
  audio = path.join(dir, 'memo.m4a');
  model = path.join(dir, 'ggml-tiny.bin');
  await fs.writeFile(audio, 'fake audio');
  await fs.writeFile(model, 'fake model');
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** Fake ffmpeg + whisper-cli: whisper writes `<-of>.txt` like the real one. */
function fakeRun(transcript = 'Hello Rich, this is the memo.') {
  return vi.fn(async (file: string, args: string[]) => {
    if (file.endsWith('whisper-cli')) {
      const of = args[args.indexOf('-of') + 1]!;
      await fs.writeFile(`${of}.txt`, `${transcript}\n`);
    }
    return { stdout: '', stderr: '' };
  });
}

const allowAll = () => ({ allowed: true });

describe('transcribe_audio', () => {
  it('converts with ffmpeg, transcribes with whisper and returns the text', async () => {
    const run = fakeRun();
    const tool = createTranscribeTool({ validatePath: allowAll, modelPath: model, whisperBin: 'whisper-cli', ffmpegBin: 'ffmpeg', run });
    const out = await tool.handler({ file_path: audio, language: 'en' }) as { text: string; language: string };
    expect(out.text).toBe('Hello Rich, this is the memo.');
    expect(out.language).toBe('en');
    expect(run.mock.calls[0]![0]).toBe('ffmpeg');
    expect(run.mock.calls[0]![1]).toEqual(expect.arrayContaining(['-i', audio, '-ar', '16000', '-ac', '1']));
    expect(run.mock.calls[1]![1]).toEqual(expect.arrayContaining(['-m', model, '-l', 'en', '-nt']));
  });

  it('refuses a path the policy denies, before running anything', async () => {
    const run = fakeRun();
    const tool = createTranscribeTool({ validatePath: () => ({ allowed: false, reason: 'outside allowed paths' }), modelPath: model, run });
    await expect(tool.handler({ file_path: audio })).rejects.toThrow('outside allowed paths');
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses sensitive files even when the policy would allow them', async () => {
    const run = fakeRun();
    const tool = createTranscribeTool({ validatePath: allowAll, modelPath: model, run });
    await expect(tool.handler({ file_path: '~/.ssh/id_rsa' })).rejects.toThrow(/sensitive/);
    expect(run).not.toHaveBeenCalled();
  });

  it('a language that is not an ISO code falls back to auto (no argument smuggling)', async () => {
    const run = fakeRun();
    const tool = createTranscribeTool({ validatePath: allowAll, modelPath: model, whisperBin: 'whisper-cli', run });
    await tool.handler({ file_path: audio, language: 'en -m /etc/passwd' });
    const args = run.mock.calls[1]![1];
    expect(args[args.indexOf('-l') + 1]).toBe('auto');
  });

  it('explains how to install whisper when it is missing', async () => {
    const run = vi.fn(async () => { throw Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }); });
    const tool = createTranscribeTool({ validatePath: allowAll, modelPath: model, ffmpegBin: 'ffmpeg', run });
    await expect(tool.handler({ file_path: audio })).rejects.toThrow(/brew install whisper-cpp ffmpeg/);
  });

  it('cleans up its temp directory', async () => {
    const before = (await fs.readdir(os.tmpdir())).filter(f => f.startsWith('zora-transcribe-') && !f.includes('test')).length;
    const tool = createTranscribeTool({ validatePath: allowAll, modelPath: model, whisperBin: 'whisper-cli', run: fakeRun() });
    await tool.handler({ file_path: audio });
    const after = (await fs.readdir(os.tmpdir())).filter(f => f.startsWith('zora-transcribe-') && !f.includes('test')).length;
    expect(after).toBe(before);
  });
});
