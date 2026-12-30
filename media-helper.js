const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const KNOWN_FFMPEG_PATHS = [
  'ffmpeg',
  'C:\\Users\\Lenovo\\AppData\\Local\\Programs\\Python\\Python311\\Lib\\site-packages\\imageio_ffmpeg\\binaries\\ffmpeg-win-x86_64-v7.1.exe',
];

let cachedFfmpegPath = null;

async function getFfmpegPath() {
  if (cachedFfmpegPath) return cachedFfmpegPath;

  for (const candidate of KNOWN_FFMPEG_PATHS) {
    if (candidate === 'ffmpeg' || fs.existsSync(candidate)) {
      try {
        await execFileAsync(candidate, ['-version']);
        cachedFfmpegPath = candidate;
        return cachedFfmpegPath;
      } catch {
        // Thử đường dẫn tiếp theo
      }
    }
  }

  try {
    const { stdout } = await execFileAsync('python', [
      '-c',
      'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())',
    ]);
    const pyPath = stdout.trim();
    if (pyPath && fs.existsSync(pyPath)) {
      cachedFfmpegPath = pyPath;
      return cachedFfmpegPath;
    }
  } catch {
    // Không tìm thấy qua python
  }

  throw new Error('Không tìm thấy ffmpeg để xử lý âm thanh.');
}

async function extractAudioToMp3(inputPath, outputMp3Path) {
  const ffmpeg = await getFfmpegPath();
  await execFileAsync(ffmpeg, [
    '-y',
    '-i',
    inputPath,
    '-vn',
    '-acodec',
    'libmp3lame',
    '-q:a',
    '2',
    outputMp3Path,
  ]);
}

async function hasAudioStream(videoPath) {
  const ffmpeg = await getFfmpegPath();
  try {
    await execFileAsync(ffmpeg, ['-i', videoPath]);
  } catch (err) {
    const stderr = (err && err.stderr) || '';
    return /Stream #\d+:\d+.*Audio:/i.test(stderr);
  }
  return false;
}

async function mergeAudioIntoVideo(videoPath, audioPath, outputVideoPath, mode = 'replace') {
  const ffmpeg = await getFfmpegPath();
  const videoHasAudio = mode === 'mix' ? await hasAudioStream(videoPath) : false;

  if (mode === 'mix' && videoHasAudio) {
    await execFileAsync(ffmpeg, [
      '-y',
      '-i',
      videoPath,
      '-stream_loop',
      '-1',
      '-i',
      audioPath,
      '-filter_complex',
      '[1:a]volume=0.25[bg];[0:a][bg]amix=inputs=2:duration=first:dropout_transition=2[aout]',
      '-map',
      '0:v:0',
      '-map',
      '[aout]',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-shortest',
      outputVideoPath,
    ]);
  } else {
    await execFileAsync(ffmpeg, [
      '-y',
      '-i',
      videoPath,
      '-stream_loop',
      '-1',
      '-i',
      audioPath,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-shortest',
      outputVideoPath,
    ]);
  }
}

module.exports = {
  getFfmpegPath,
  extractAudioToMp3,
  mergeAudioIntoVideo,
};
