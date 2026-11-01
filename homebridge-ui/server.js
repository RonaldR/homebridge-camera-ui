import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';

import readline from 'readline';
import child_process from 'child_process';
import fs from 'fs-extra';
import ffmpegPath from 'ffmpeg-for-homebridge';

import * as cameraUtils from 'camera.ui/src/controller/camera/utils/camera.utils.js';
import { defaultVideoProcess } from 'camera.ui/src/services/config/config.defaults.js';

import { isMissingVideoProcessor, normalizeFFmpegVersion } from '../services/config/ffmpeg.utils.js';

let streams = {};

class UiServer extends HomebridgePluginUiServer {
  constructor() {
    super();

    streams = {};

    this.codecs = {
      ffmpegVersion: null,
      probe: false,
      timedout: false,
      audio: [],
      video: [],
      bitrate: '? kb/s',
      mapvideo: '',
      mapaudio: '',
    };

    this.onRequest('/interfaceConfig', this.getInterfaceConfig.bind(this));
    this.onRequest('/cameras', this.getCameras.bind(this));
    this.onRequest('/startStream', this.startStream.bind(this));
    this.onRequest('/stopStream', this.stopStream.bind(this));
    this.onRequest('/stopStreams', this.stopStreams.bind(this));

    this.ready();
  }

  async getInterfaceConfig() {
    const config = (await fs.readJSON(this.homebridgeConfigPath, { throws: false })) || {};

    if (Array.isArray(config.platforms)) {
      const cameraUI = config.platforms.find((plugin) => plugin && plugin.platform === 'CameraUI');

      if (cameraUI && !cameraUI.disableCameraUi) {
        const isHttps = Boolean(cameraUI.ssl && cameraUI.ssl.active && cameraUI.ssl.key && cameraUI.ssl.cert);

        return {
          protocol: isHttps ? 'https' : 'http',
          port: cameraUI.port || 8081,
        };
      }
    }

    return false;
  }

  async getCameras() {
    let cameras = [];
    const config = await fs.readJSON(this.homebridgeConfigPath, { throws: false });

    if (config && config.platforms) {
      const cameraUI = config.platforms.find((plugin) => plugin && plugin.platform === 'CameraUI');

      if (cameraUI && cameraUI.cameras) {
        cameras = cameraUI.cameras.filter((camera) => camera && camera.videoConfig && camera.videoConfig.source);

        for (const camera of cameras) {
          const videoConfig = cameraUtils.generateVideoConfig(camera.videoConfig);

          let cameraHeight = videoConfig.maxHeight;
          let cameraWidth = videoConfig.maxWidth;
          let rate = videoConfig.maxFPS >= 20 ? videoConfig.maxFPS : 20;
          let videoProcessor = cameraUI.options && cameraUI.options.videoProcessor;

          if (!videoProcessor || isMissingVideoProcessor(videoProcessor)) {
            videoProcessor = ffmpegPath || defaultVideoProcess;
          }

          await this.probe(camera.name, videoProcessor, camera.videoConfig.source);

          let source = cameraUtils.generateInputSource(videoConfig);
          source = cameraUtils.checkDeprecatedFFmpegArguments(this.codecs.ffmpegVersion, source);

          const options = {
            name: camera.name,
            source: Array.isArray(source) ? source.join(' ') : source,
            ffmpegOptions: {
              '-s': `${cameraWidth}x${cameraHeight}`,
              '-b:v': '299k',
              '-r': rate,
              '-bf': 0,
              '-preset:v': 'ultrafast',
              '-threads': '1',
            },
            ffmpegPath: videoProcessor,
          };

          streams[camera.name] = options;
        }
      }
    }

    return cameras;
  }

  startStream(cameraName) {
    return new Promise((resolve, reject) => {
      if (!cameraName) return;

      if (!streams[cameraName]) {
        reject(new RequestError(`Camera "${cameraName}" not found!`));
      }

      const additionalFlags = [];

      if (streams[cameraName].ffmpegOptions) {
        for (const key of Object.keys(streams[cameraName].ffmpegOptions)) {
          additionalFlags.push(key, streams[cameraName].ffmpegOptions[key]);
        }
      }

      const spawnOptions = [
        '-hide_banner',
        '-loglevel',
        'error',
        ...streams[cameraName].source.split(/\s+/),
        '-f',
        'mpegts',
        '-vcodec',
        'mpeg1video',
        ...additionalFlags,
        '-an',
        '-q',
        '1',
        '-max_muxing_queue_size',
        '9999',
        '-',
      ];

      console.log(
        `${cameraName}: Stream command: ${streams[cameraName].ffmpegPath} ${spawnOptions.toString().replace(/,/g, ' ')}`
      );

      // /cameras replaces streams[cameraName], the exit event still needs to know if this stream was stopped
      const session = streams[cameraName];
      session.stopped = false;

      streams[cameraName].stream = child_process.spawn(streams[cameraName].ffmpegPath, spawnOptions, {
        env: process.env,
      });

      const errors = [];

      streams[cameraName].stream.stdout.on('data', (data) => {
        this.pushEvent(`stream/${cameraName}`, data);
      });

      streams[cameraName].stream.stderr.on('data', (data) => errors.push(data));

      // e.g. the video processor can not be found, no exit event follows and without a listener the process crashes
      streams[cameraName].stream.on('error', (error) => {
        streams[cameraName].stream = false;
        reject(new RequestError(`${cameraName}: ${error.message}`));
      });

      streams[cameraName].stream.on('exit', (code, signal) => {
        streams[cameraName].stream = false;

        // FFmpeg uses several exit codes for errors, but also exits with a non-zero code when it is stopped
        if (code && !session.stopped) {
          errors.unshift(`RTSP stream exited with error! (${signal})`);
          reject(new RequestError(`${cameraName}: ${errors.join(' - ')}`));
        } else {
          console.log(`${cameraName}: Stream Exit (expected)`);
          resolve();
        }
      });
    });
  }

  stopStream(cameraName) {
    if (!cameraName) return;

    if (!streams[cameraName]) {
      throw new RequestError(`Camera "${cameraName}" not found!`);
    }

    if (streams[cameraName] && streams[cameraName].stream) {
      console.log(`${cameraName}: Stopping stream..`);
      streams[cameraName].stopped = true;
      streams[cameraName].stream.kill();
    }

    return;
  }

  stopStreams() {
    for (const cameraName of Object.keys(streams)) {
      this.stopStream(cameraName);
    }
  }

  async probe(cameraName, videoProcessor, source) {
    // eslint-disable-next-line no-unused-vars
    return new Promise((resolve, reject) => {
      let lines = 0;

      const arguments_ = ['-analyzeduration', '0', '-probesize', '5000', ...source.split(/\s+/)];

      console.log(`${cameraName}: Probe stream: ${videoProcessor} ${arguments_.join(' ')}`);

      let cp = child_process.spawn(videoProcessor, arguments_, {
        env: process.env,
      });

      const stderr = readline.createInterface({
        input: cp.stderr,
        terminal: false,
      });

      stderr.on('line', (line) => {
        if (lines === 0) {
          this.codecs.ffmpegVersion = normalizeFFmpegVersion(line.split(' ')[2]);
        }

        const bitrateLine = line.includes('start: ') && line.includes('bitrate: ') ? line.split('bitrate: ')[1] : false;

        if (bitrateLine) {
          this.codecs.bitrate = bitrateLine;
        }

        const audioLine = line.includes('Audio: ') ? line.split('Audio: ')[1] : false;

        if (audioLine) {
          this.codecs.audio = audioLine.split(', ');
          this.codecs.mapaudio = line.split('Stream #')[1]?.split(': Audio')[0];
        }

        const videoLine = line.includes('Video: ') ? line.split('Video: ')[1] : false;

        if (videoLine) {
          this.codecs.video = videoLine.split(', ');
          this.codecs.mapvideo = line.split('Stream #')[1]?.split(': Video')[0];
        }

        lines++;
      });

      // e.g. the video processor can not be found, no exit event follows and without a listener the process crashes
      cp.on('error', (error) => {
        console.warn(`${cameraName}: Can not probe stream: ${error.message}`);

        cp = null;

        resolve(this.codecs);
      });

      cp.on('exit', () => {
        this.codecs.probe = true;
        console.log(`${cameraName}: ${JSON.stringify(this.codecs)}`);

        cp = null;

        resolve(this.codecs);
      });

      setTimeout(() => {
        if (cp) {
          console.warn(`${cameraName}: Can not determine stream codecs, probe timed out`);

          this.codecs.timedout = true;
          cp.kill('SIGKILL');
        }
      }, 10000);
    });
  }
}

(() => {
  return new UiServer();
})();
