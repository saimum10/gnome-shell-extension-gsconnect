// SPDX-FileCopyrightText: GSConnect Developers https://github.com/GSConnect
//
// SPDX-License-Identifier: GPL-2.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import Plugin from '../plugin.js';
import IdleTimer from '../utils/idle.js';
import * as Opus from '../utils/opus.js';


export const Metadata = {
    label: _('Audio Stream'),
    description: _('Play this computer\'s audio on the device speaker'),
    id: 'org.gnome.Shell.Extensions.GSConnect.Plugin.AudioStream',
    incomingCapabilities: [
        'kdeconnect.audiostream.request',
        'kdeconnect.audiostream.codec',
    ],
    outgoingCapabilities: [
        'kdeconnect.audiostream',
        'kdeconnect.audiostream.codec',
    ],
    actions: {
        startAudioStream: {
            label: _('Play Audio on Phone'),
            icon_name: 'audio-speakers-symbolic',

            parameter_type: null,
            incoming: [],
            outgoing: ['kdeconnect.audiostream'],
        },
        stopAudioStream: {
            label: _('Stop Audio on Phone'),
            icon_name: 'media-playback-stop-symbolic',

            parameter_type: null,
            incoming: [],
            outgoing: ['kdeconnect.audiostream'],
        },
    },
};


// How long to wait for the device to connect to the audio stream. If it never
// does, the stream is given up and everything is put back as it was.
const CONNECT_TIMEOUT_SECONDS = 15;

// Bitrate of the Opus stream (stereo), in bits per second
const OPUS_BITRATE = 96000;

// How long nothing may be played before the stream is stopped (only if the
// `auto-stop-speaker` setting is on)
const IDLE_TIMEOUT_SECONDS = 10 * 60;

// Loudest sample (of 32768) that still counts as silence. Digital silence is
// exactly 0, this leaves room for dither noise.
const SILENCE_PEAK = 64;


/**
 * AudioStream Plugin
 *
 * Streams the audio that is playing on this computer (the monitor of the
 * default PulseAudio/PipeWire sink) to the paired device as raw PCM over a
 * KDE Connect payload socket. The device is expected to play it back.
 *
 * Protocol (custom, ignored by stock KDE Connect):
 *
 *   computer -> device  kdeconnect.audiostream
 *       body: {sampleRate: 48000, channels: 2, encoding: 'pcm_s16le'}
 *       payload: endless PCM stream (payloadSize = -1)
 *
 *       With the `codec` setting on Opus the body is {sampleRate: 48000,
 *       channels: 2, encoding: 'opus'} and the payload is Opus, see
 *       utils/opus.js for the framing.
 *
 *   computer <-> device  kdeconnect.audiostream.codec
 *       body: {codec: 'pcm' | 'opus'} sets the `codec` setting on the other
 *       side (so the setting is the same on both), {request: true} asks for
 *       it. The computer asks when it connects, so the device's value wins.
 *
 *   computer -> device  kdeconnect.audiostream  body: {stop: true}
 *       (no payload) asks the device to stop playback
 *
 *   device -> computer  kdeconnect.audiostream.request  body: {stop: true}
 *       asks the computer to stop streaming
 *
 *   device -> computer  kdeconnect.audiostream.request  body: {start: true}
 *       asks the computer to start streaming (the switch on the device)
 *
 * Nothing is streamed and nothing is created until the stream is switched on
 * (Play Audio on Phone). Then a virtual output "<device> Speaker" (a null
 * sink) is created, so it shows up in the sound settings and anything played
 * on it is only heard on the device. Once the device has connected to the
 * stream, the default output is switched to it (and running streams are moved
 * over); until then the computer keeps playing on its normal output, and if the
 * device does not connect within 15 seconds the stream is cancelled. Switching
 * off restores
 * the previous output and removes the virtual output again. Both behaviours
 * can be turned off in the plugin settings, in which case the monitor of the
 * default output is streamed.
 *
 * With the `auto-stop-speaker` setting on, the stream is stopped (the same as
 * Stop Audio on Phone) when no sound has gone through the streamed source for
 * 10 minutes. That covers both "no app is playing" and "an app is playing
 * silence". The level is measured on a second, low rate mono capture of the
 * same source, so it costs next to nothing, and it only runs while the
 * setting is on and the stream is on.
 *
 * Requires `parec` and `pactl` (Debian/Ubuntu: apt install pulseaudio-utils).
 * Opus also needs GStreamer, see utils/opus.js. Without it the stream is PCM.
 */
const AudioStreamPlugin = GObject.registerClass({
    GTypeName: 'GSConnectAudioStreamPlugin',
}, class AudioStreamPlugin extends Plugin {

    _init(device) {
        super._init(device, 'audiostream');

        this._streaming = false;
        this._proc = null;
        this._streamCancellable = null;

        // Encodes the stream when the codec is Opus
        this._encProc = null;

        // Keeps the codec setting equal to the one on the device
        this._codecSync = new Opus.CodecSync(
            this,
            'kdeconnect.audiostream.codec'
        );

        // Virtual output state
        this._sinkModule = null;
        this._sinkPending = null;
        this._previousSink = null;

        // Loading/unloading the sink and switching/restoring the default
        // output all touch the same PulseAudio state: run them one by one
        this._outputChain = Promise.resolve();

        // Stops the stream when nothing has been played for a while
        this._idleTimer = new IdleTimer(
            IDLE_TIMEOUT_SECONDS,
            () => this._onIdleTimeout()
        );
        this._streamSource = null;
        this._levelProc = null;
        this._levelCancellable = null;

        if (this.settings) {
            this._autoStopChangedId = this.settings.connect(
                'changed::auto-stop-speaker',
                () => this._updateIdleWatch()
            );
        }
    }

    get _sinkName() {
        return `gsconnect_speaker_${this.device.id.replace(/\W+/g, '_')}`;
    }

    get streaming() {
        return this._streaming;
    }

    connected() {
        super.connected();
        this._updateActions();
        this._codecSync.connected();

        // A crashed or restarted shell leaves its virtual output behind
        this._serialize(() => this._unloadStaleSink())
            .catch(e => debug(e, this.device.name));
    }

    disconnected() {
        this._stopStream();
        this._unloadVirtualSink();
        super.disconnected();
    }

    handlePacket(packet) {
        switch (packet.type) {
            case 'kdeconnect.audiostream.codec':
                this._codecSync.handlePacket(packet);
                break;

            case 'kdeconnect.audiostream.request':
                if (packet.body.stop)
                    this.stopAudioStream();
                else if (packet.body.start)
                    this.startAudioStream();
                break;
        }
    }

    /**
     * Only one of start/stop is available at a time, the menu hides disabled
     * actions.
     */
    _updateActions() {
        const start = this.device.lookup_action('startAudioStream');
        const stop = this.device.lookup_action('stopAudioStream');

        if (start !== null)
            start.enabled = this.device.connected && !this._streaming;

        if (stop !== null)
            stop.enabled = this.device.connected && this._streaming;
    }

    _getSetting(key, fallback) {
        try {
            if (this.settings)
                return this.settings.get_value(key).unpack();
        } catch (e) {
            debug(e, this.device.name);
        }

        return fallback;
    }

    /**
     * Run a pactl command and return its trimmed output.
     *
     * @param {string[]} args - Arguments for pactl
     * @returns {Promise<string>} The command's stdout
     */
    async _pactl(args) {
        const proc = new Gio.Subprocess({
            argv: ['pactl', ...args],
            flags: Gio.SubprocessFlags.STDOUT_PIPE |
                   Gio.SubprocessFlags.STDERR_SILENCE,
        });
        proc.init(null);

        const [stdout] = await proc.communicate_utf8_async(null, null);

        if (!proc.get_successful())
            throw new Error(`pactl ${args[0]} failed`);

        return stdout.trim();
    }

    /**
     * Run `pactl list short <what>` and return the rows split into columns.
     *
     * @param {string} what - `sinks`, `sink-inputs` or `modules`
     * @returns {Promise<string[][]>} The rows
     */
    async _pactlList(what) {
        const out = await this._pactl(['list', 'short', what]);

        return out.split('\n').filter(Boolean).map(line => line.split('\t'));
    }

    /**
     * Run `task` once every earlier output task has finished, so that
     * loading the sink, switching the output, restoring it and unloading the
     * sink can never overlap (eg. Stop pressed in the middle of a switch).
     *
     * @param {Function} task - Async function to run
     * @returns {Promise<*>} The task's result
     */
    _serialize(task) {
        const result = this._outputChain.then(task);

        // A failing task must not block the ones queued behind it
        this._outputChain = result.catch(() => {});

        return result;
    }

    /**
     * Create the virtual output for this device, unless it already exists.
     *
     * @returns {Promise<string|null>} The sink name, or null if disabled
     */
    _ensureVirtualSink() {
        if (!this._getSetting('virtual-sink', true))
            return Promise.resolve(null);

        // Connecting and starting a stream can race, load the module once
        if (this._sinkPending === null) {
            this._sinkPending = this._serialize(() => this._loadVirtualSink()).finally(() => {
                this._sinkPending = null;
            });
        }

        return this._sinkPending;
    }

    /**
     * Unload the virtual output modules that this plugin did not load itself.
     *
     * After the shell crashed or restarted the old output is still there, but
     * the module id is lost, so it would never be unloaded. Find it by its
     * sink name instead.
     *
     * @returns {Promise<void>} Resolves once the leftovers are gone
     */
    async _unloadStaleSink() {
        const name = `sink_name=${this._sinkName}`;
        const modules = await this._pactlList('modules');

        for (const [id, type, args = ''] of modules) {
            // Ours is unloaded by _unloadVirtualSink()
            if (type !== 'module-null-sink' || id === this._sinkModule)
                continue;

            if (!args.replace(/["']/g, '').split(/\s+/).includes(name))
                continue;

            try {
                await this._pactl(['unload-module', id]);
            } catch (e) {
                debug(e, this.device.name);
            }
        }
    }

    async _loadVirtualSink() {
        const name = this._sinkName;
        let sinks = await this._pactlList('sinks');

        // Already loaded by this plugin
        if (this._sinkModule !== null && sinks.some(row => row[1] === name))
            return name;

        // Anything else with this name is a leftover: remove it so the new
        // module is ours and gets unloaded again
        await this._unloadStaleSink();
        sinks = await this._pactlList('sinks');

        // Could not remove it, use it as it is
        if (sinks.some(row => row[1] === name))
            return name;

        // Quotes would end the description early
        const label = `${this.device.name} Speaker`.replace(/["\\]/g, '');

        this._sinkModule = await this._pactl([
            'load-module', 'module-null-sink',
            `sink_name=${name}`,
            `sink_properties=device.description="${label}"`,
        ]);

        return name;
    }

    /**
     * Unload the virtual output. Queued behind any pending restore, so the
     * streams are moved back before the sink goes away.
     *
     * @returns {Promise<void>} Resolves once the sink is gone
     */
    _unloadVirtualSink() {
        return this._serialize(async () => {
            const id = this._sinkModule;
            this._sinkModule = null;

            if (id === null)
                return;

            try {
                await this._pactl(['unload-module', id]);
            } catch (e) {
                debug(e, this.device.name);
            }
        });
    }

    /**
     * Make `sinkName` the default output and move the streams that are playing
     * on the current default output over to it.
     *
     * @param {string} sinkName - The sink to switch to
     * @param {Gio.Cancellable} [cancellable] - Skip the switch if cancelled
     * @returns {Promise<void>} Resolves once the switch is done
     */
    _switchOutput(sinkName, cancellable = null) {
        return this._serialize(async () => {
            // Stopped while this was waiting in the queue
            if (cancellable?.is_cancelled())
                return;

            const previous = await this._pactl(['get-default-sink']);

            if (previous === sinkName)
                return;

            // Remember it first, so it is restored even if we are stopped
            // midway
            this._previousSink = previous;
            await this._pactl(['set-default-sink', sinkName]);

            const sinks = await this._pactlList('sinks');
            const from = sinks.find(row => row[1] === previous)?.[0];

            if (from === undefined)
                return;

            for (const [id, sink] of await this._pactlList('sink-inputs')) {
                if (sink !== from)
                    continue;

                try {
                    await this._pactl(['move-sink-input', id, sinkName]);
                } catch (e) {
                    debug(e, this.device.name);
                }
            }
        });
    }

    /**
     * Undo _switchOutput(): restore the default output and move the streams
     * that are on the virtual output back. Runs after any switch that is still
     * in progress and reads the state only when its turn comes.
     *
     * @returns {Promise<void>} Resolves once the output is restored
     */
    _restoreOutput() {
        return this._serialize(async () => {
            const previous = this._previousSink;
            this._previousSink = null;

            if (previous === null)
                return;

            try {
                const sinks = await this._pactlList('sinks');
                const ours = sinks.find(row => row[1] === this._sinkName)?.[0];

                await this._pactl(['set-default-sink', previous]);

                if (ours === undefined)
                    return;

                for (const [id, sink] of await this._pactlList('sink-inputs')) {
                    if (sink === ours)
                        await this._pactl(['move-sink-input', id, previous]);
                }
            } catch (e) {
                // eg. the previous output was unplugged in the meantime
                debug(e, this.device.name);
            }
        });
    }

    /**
     * Start capturing the audio output and streaming it to the device.
     */
    async startAudioStream() {
        if (this._streaming || !this.device.connected)
            return;

        let sampleRate = this._getSetting('sample-rate', 48000);
        const channels = 2;
        let source = this._getSetting('source', '@DEFAULT_MONITOR@');

        this._streaming = true;
        const cancellable = new Gio.Cancellable();
        this._streamCancellable = cancellable;
        this._updateActions();

        let proc = null;
        let encProc = null;
        let sink = null;

        try {
            // Opus needs GStreamer: without it the stream is PCM
            let opus = this._codecSync.codec === Opus.CODEC_OPUS;

            if (opus && !await Opus.isAvailable()) {
                opus = false;

                this.device.showNotification({
                    id: 'audiostream-error',
                    title: _('Audio Stream'),
                    body: Opus.MISSING_MESSAGE,
                    icon: new Gio.ThemedIcon({name: 'dialog-warning-symbolic'}),
                });
            }

            // Opus always runs at 48000 Hz
            if (opus)
                sampleRate = Opus.SAMPLE_RATE;

            // Stopped while GStreamer was being looked for
            if (cancellable.is_cancelled())
                return;

            // Prefer the virtual output. If it can't be created (eg. pactl
            // is missing) fall back to the monitor of the default output.
            // Creating it is silent: the default output is only switched
            // once the device has connected (see onConnected below).
            try {
                sink = await this._ensureVirtualSink();

                if (sink !== null)
                    source = `${sink}.monitor`;
            } catch (e) {
                debug(e, this.device.name);
                sink = null;
            }

            // Stopped while the virtual output was being set up
            if (cancellable.is_cancelled())
                return;

            // parec writes raw PCM to stdout. A small latency target keeps the
            // buffering in the audio server short.
            proc = new Gio.Subprocess({
                argv: [
                    'parec',
                    '--raw',
                    `--device=${source}`,
                    '--format=s16le',
                    `--rate=${sampleRate}`,
                    `--channels=${channels}`,
                    '--latency-msec=40',
                    `--client-name=GSConnect (${this.device.name})`,
                    '--stream-name=Audio to device',
                ],
                flags: Gio.SubprocessFlags.STDOUT_PIPE,
            });
            proc.init(null);
            this._proc = proc;

            this._streamSource = source;
            this._updateIdleWatch();

            let stdout = proc.get_stdout_pipe();

            if (opus) {
                // parec -> encoder -> device. The encoder reads raw PCM and
                // writes framed Opus, so the rest is the same as for PCM.
                encProc = new Gio.Subprocess({
                    argv: Opus.encoderArgv(channels, OPUS_BITRATE),
                    flags: Gio.SubprocessFlags.STDIN_PIPE |
                           Gio.SubprocessFlags.STDOUT_PIPE,
                });
                encProc.init(null);
                this._encProc = encProc;

                // Ends when parec is stopped or the stream is cancelled
                encProc.get_stdin_pipe().splice_async(
                    stdout,
                    (Gio.OutputStreamSpliceFlags.CLOSE_SOURCE |
                     Gio.OutputStreamSpliceFlags.CLOSE_TARGET),
                    GLib.PRIORITY_DEFAULT,
                    cancellable
                ).catch(e => {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        debug(e, this.device.name);
                });

                stdout = encProc.get_stdout_pipe();
            }

            const packet = {
                type: 'kdeconnect.audiostream',
                body: {
                    sampleRate: sampleRate,
                    channels: channels,
                    encoding: opus ? Opus.ENCODING_OPUS : Opus.ENCODING_PCM,
                },
            };

            // The stream has no known length, so payloadSize is -1. upload()
            // reports a size mismatch once the stream ends, which is expected.
            // It gives up if the device does not connect in time, and only
            // then (onConnected) is the default output switched, so the
            // computer is never left silent by a device that doesn't answer.
            await this.device.channel.upload(
                packet,
                stdout,
                -1,
                cancellable,
                {
                    timeout: CONNECT_TIMEOUT_SECONDS,
                    onConnected: () => {
                        if (sink === null ||
                            !this._getSetting('switch-output', true))
                            return;

                        this._switchOutput(sink, cancellable)
                            .catch(e => debug(e, this.device.name));
                    },
                }
            );
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) &&
                !e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.PARTIAL_INPUT))
                debug(e, this.device.name);

            // The device never connected: tell the user, and the device
            // (which may just be slow) not to start playing later
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT) &&
                this._streamCancellable === cancellable) {
                this.device.showNotification({
                    id: 'audiostream-timeout',
                    title: _('Audio Stream'),
                    body: _('The device did not connect to the audio stream'),
                    icon: new Gio.ThemedIcon({name: 'dialog-warning-symbolic'}),
                });

                try {
                    if (this.device.connected) {
                        this.device.sendPacket({
                            type: 'kdeconnect.audiostream',
                            body: {stop: true},
                        });
                    }
                } catch (err) {
                    debug(err, this.device.name);
                }
            }

            if (e.message?.includes('No such file') ||
                e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                this.device.showNotification({
                    id: 'audiostream-error',
                    title: _('Audio Stream'),
                    body: _('parec was not found. Install pulseaudio-utils.'),
                    icon: new Gio.ThemedIcon({name: 'dialog-error-symbolic'}),
                });
            }
        } finally {
            // A newer stream may already have replaced this one, so only tear
            // down shared state if it still belongs to this session
            if (this._streamCancellable === cancellable) {
                this._stopStream();
            } else {
                proc?.force_exit();
                encProc?.force_exit();
            }
        }
    }

    /**
     * Stop streaming and tell the device to stop playback.
     */
    stopAudioStream() {
        if (!this._streaming)
            return;

        this._stopStream();

        try {
            if (this.device.connected) {
                this.device.sendPacket({
                    type: 'kdeconnect.audiostream',
                    body: {stop: true},
                });
            }
        } catch (e) {
            debug(e, this.device.name);
        }
    }

    get _autoStop() {
        return this._getSetting('auto-stop-speaker', false);
    }

    /**
     * Measure the sound level while streaming and the `auto-stop-speaker`
     * setting is on, and stop measuring otherwise.
     */
    _updateIdleWatch() {
        if (this._streaming && this._streamSource !== null && this._autoStop)
            this._startLevelWatch(this._streamSource);
        else
            this._stopLevelWatch();
    }

    /**
     * Capture the streamed source a second time, as 16 kHz mono, only to look
     * at its level.
     *
     * @param {string} source - The source the stream is captured from
     */
    _startLevelWatch(source) {
        if (this._levelProc !== null)
            return;

        try {
            const proc = new Gio.Subprocess({
                argv: [
                    'parec',
                    '--raw',
                    `--device=${source}`,
                    '--format=s16le',
                    '--rate=16000',
                    '--channels=1',
                    '--latency-msec=250',
                    `--client-name=GSConnect (${this.device.name})`,
                    '--stream-name=Silence detection',
                ],
                flags: Gio.SubprocessFlags.STDOUT_PIPE |
                       Gio.SubprocessFlags.STDERR_SILENCE,
            });
            proc.init(null);

            const cancellable = new Gio.Cancellable();
            this._levelProc = proc;
            this._levelCancellable = cancellable;

            // Nothing has been heard yet, so the countdown starts now
            this._idleTimer.idle();

            this._readLevels(proc, cancellable)
                .catch(e => debug(e, this.device.name));
        } catch (e) {
            debug(e, this.device.name);
        }
    }

    _stopLevelWatch() {
        this._idleTimer.stop();

        if (this._levelCancellable !== null) {
            this._levelCancellable.cancel();
            this._levelCancellable = null;
        }

        if (this._levelProc !== null) {
            try {
                this._levelProc.force_exit();
            } catch (e) {
                debug(e, this.device.name);
            }

            this._levelProc = null;
        }
    }

    /**
     * Read the level capture. Any chunk with sound resets the countdown, a
     * silent one lets it run.
     *
     * @param {Gio.Subprocess} proc - The level capture process
     * @param {Gio.Cancellable} cancellable - Cancelled when watching stops
     * @returns {Promise<void>} Resolves when the capture has ended
     */
    async _readLevels(proc, cancellable) {
        const stdout = proc.get_stdout_pipe();
        let low = -1;

        try {
            for (;;) {
                const bytes = await new Promise((resolve, reject) => {
                    stdout.read_bytes_async(
                        8192,
                        GLib.PRIORITY_LOW,
                        cancellable,
                        (stream, res) => {
                            try {
                                resolve(stream.read_bytes_finish(res));
                            } catch (e) {
                                reject(e);
                            }
                        }
                    );
                });

                if (bytes.get_size() === 0)
                    break;

                // s16le samples, a chunk may end in the middle of one
                const data = bytes.toArray();
                let peak = 0;

                for (let i = 0; i < data.length; i++) {
                    if (low < 0) {
                        low = data[i];
                        continue;
                    }

                    const sample = ((data[i] << 8) | low) << 16 >> 16;
                    low = -1;

                    const level = sample < 0 ? -sample : sample;

                    if (level > peak)
                        peak = level;
                }

                if (peak > SILENCE_PEAK)
                    this._idleTimer.busy();
                else
                    this._idleTimer.idle();
            }
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                debug(e, this.device.name);
        } finally {
            // The capture ended by itself: the level is unknown, so never
            // stop on the strength of it
            if (this._levelProc === proc) {
                this._levelProc = null;
                this._levelCancellable = null;
                this._idleTimer.stop();
            }
        }
    }

    /**
     * Nothing was played for the whole period: stop streaming, the same as
     * Stop Audio on Phone.
     */
    _onIdleTimeout() {
        if (!this._streaming || !this._autoStop)
            return;

        this.device.showNotification({
            id: 'audiostream-idle',
            title: _('Audio Stream'),
            body: _('Stopped because no sound was played for 10 minutes'),
            icon: new Gio.ThemedIcon({name: 'audio-speakers-symbolic'}),
        });

        this.stopAudioStream();
    }

    _stopStream() {
        const wasStreaming = this._streaming;
        this._streaming = false;

        this._streamSource = null;
        this._stopLevelWatch();

        // Always queue it when a stream was running: a switch may still be in
        // flight, and _previousSink is only known once it gets there
        if (wasStreaming || this._previousSink !== null)
            this._restoreOutput().catch(e => debug(e, this.device.name));

        // The virtual output only exists while streaming. Queued behind the
        // restore, so the streams are moved back before the sink goes away
        if (wasStreaming || this._sinkModule !== null)
            this._unloadVirtualSink().catch(e => debug(e, this.device.name));

        if (this._streamCancellable !== null) {
            this._streamCancellable.cancel();
            this._streamCancellable = null;
        }

        if (this._proc !== null) {
            try {
                this._proc.force_exit();
            } catch (e) {
                debug(e, this.device.name);
            }

            this._proc = null;
        }

        if (this._encProc !== null) {
            try {
                this._encProc.force_exit();
            } catch (e) {
                debug(e, this.device.name);
            }

            this._encProc = null;
        }

        this._updateActions();
    }

    destroy() {
        this._codecSync.destroy();

        if (this._autoStopChangedId) {
            this.settings.disconnect(this._autoStopChangedId);
            this._autoStopChangedId = 0;
        }

        this._stopStream();
        this._unloadVirtualSink();
        super.destroy();
    }
});

export default AudioStreamPlugin;
