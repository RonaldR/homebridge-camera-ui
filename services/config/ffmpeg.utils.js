'use-strict';

import { spawnSync } from 'child_process';
import fs from 'fs-extra';
import path from 'path';

// the video processor is saved to config.json, so it can point to the ffmpeg of an uninstalled plugin
export const isMissingVideoProcessor = (videoProcessor) => {
  if (!videoProcessor) {
    return false;
  }

  if (path.isAbsolute(videoProcessor)) {
    return !fs.existsSync(videoProcessor);
  }

  // searched in the PATH, running it is the only reliable check on all platforms
  return spawnSync(videoProcessor, ['-version'], { stdio: 'ignore', timeout: 5000 }).error?.code === 'ENOENT';
};

// camera.ui only replaces -stimeout (removed in FFmpeg 5) by -timeout if it can parse the FFmpeg version, which
// fails for e.g. "8.0-homebridge-linux-x86_64" of the included FFmpeg, "n8.0.1" or "N-120000-gabcdef"
export const normalizeFFmpegVersion = (version) => {
  if (typeof version !== 'string') {
    return version;
  }

  // git builds have no version number and are newer than FFmpeg 5
  if (version.startsWith('N-')) {
    return '5.0.0';
  }

  return /^n?(\d+(?:\.\d+)*)(?=$|[+~-])/.exec(version)?.[1] ?? version;
};

// without camera.ui the source is not probed, so the FFmpeg version has to be determined separately
export const getFFmpegVersion = (videoProcessor) => {
  const { stdout } = spawnSync(videoProcessor, ['-version'], { encoding: 'utf8', timeout: 5000 });

  return normalizeFFmpegVersion(stdout?.split(' ')[2]);
};
