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
    label: _('Phone Microphone'),
    description: _('Use the device microphone as a microphone on this computer'),
    id: 'org.gnome.Shell.Extensions.GSConnect.Plugin.MicStream',
    incomingCapabilities: [
        'kdeconnect.micstream',
        'kdeconnect.micstream.codec',
    ],
    outgoingCapabilities: [
        'kdeconnect.micstream.request',
        'kdeconnect.micstream.codec',
    ],
    actions: {
        startMicStream: {
            label: _('Use Phone Microphone'),
            icon_name: 'audio-input-microphone-symbolic',

            parameter_type: null,
            incoming: [],
            outgoing: ['kdeconnect.micstream.request'],
        },
        stopMicStream: {
            label: _('Stop Phone Microphone'),
            icon_name: 'microphone-disabled-symbolic',

            parameter_type: null,
            incoming: [],
            outgoing: ['kdeconnect.micstream.request'],
        },
    },
};


// How long to wait for the device to start recording after a request
const REQUEST_TIMEOUT_SECONDS = 20;

// How long the microphone may run without any app recording from it before
// it is stopped (only if the `auto-stop-mic` setting is on)
const IDLE_TIMEOUT_SECONDS = 10 * 60;


/**
 * MicStream Plugin
 *
 * Receives raw PCM recorded by the device microphone and exposes it to the
 * desktop as a regular input device named "<device name> Microphone".
 *
 * The virtual microphone is a single `module-pipe-source` (supported by
 * PulseAudio and pipewire-pulse) that reads raw PCM from a FIFO, and the
 * received audio is written into that FIFO. Unlike a null sink + remap-source
 * this creates no output device, so nothing extra shows up in the Output list
 * of the sound settings and nothing can be played into the microphone by
 * mistake (which is what caused echo). The source and the FIFO are named after
 * the device id (gsconnect_phone_mic_<id>), so every paired device has its own
 * microphone and one device never touches another one's.
 *
 * Protocol (custom, ignored by stock KDE Connect):
 *
 *   computer -> device  kdeconnect.micstream.request
 *       body: {start: true, sampleRate: 48000, channels: 1}
 *       asks the device to start recording. Android only allows this when the
 *       app is visible or the user taps a notification, so the device may
 *       need the user's confirmation.
 *
 *   computer -> device  kdeconnect.micstream.request  body: {stop: true}
 *
 *   device -> computer  kdeconnect.micstream
 *       body: {sampleRate: 48000, channels: 1, encoding: 'pcm_s16le'}
 *       payload: endless PCM stream (payloadSize = -1). The device may send
 *       this without being asked, eg. from a button in its own UI.
 *
 *       With the device's `codec` setting on Opus (and a device that can
 *       encode it) the body has encoding: 'opus' (always 48000 Hz) and the
 *       payload is Opus, see utils/opus.js for the framing. It is decoded to
 *       PCM here.
 *
 *   computer <-> device  kdeconnect.micstream.codec
 *       body: {codec: 'pcm' | 'opus'} sets the `codec` setting on the other
 *       side (so the setting is the same on both), {request: true} asks for
 *       it. The computer asks when it connects, so the device's value wins.
 *
 * Nothing is created until the microphone is switched on (Use Phone
 * Microphone) or the device starts streaming. The virtual microphone is
 * removed again as soon as the stream ends, so it is never listed as an input
 * while it is off.
 *
 * With the `auto-stop-mic` setting on, the microphone is stopped (the same as
 * Stop Phone Microphone) when no app has recorded from the virtual microphone
 * for 10 minutes. The recording clients are found by listening to `pactl
 * subscribe` events, so nothing is polled, and nothing at all runs while the
 * setting is off or the microphone is off.
 *
 * Requires `pactl` (Debian/Ubuntu: apt install pulseaudio-utils). Receiving
 * Opus also needs GStreamer, see utils/opus.js.
 */
const MicStreamPlugin = GObject.registerClass({
    GTypeName: 'GSConnectMicStreamPlugin',
}, class MicStreamPlugin extends Plugin {

    _init(device) {
        super._init(device, 'micstream');

        this._requested = false;
        this._receiving = false;
        this._receiveCancellable = null;
        this._proc = null;

        // Keeps the codec setting equal to the one on the device
        this._codecSync = new Opus.CodecSync(
            this,
            'kdeconnect.micstream.codec'
        );

        // Ids of the pulse modules this plugin loaded (and must unload)
        this._modules = [];

        // Sample rate and channels the loaded module was created with. They
        // are fixed when a pipe-source is loaded, so a stream in another
        // format needs the module to be loaded again.
        this._micFormat = null;

        // Loading and unloading the virtual microphone must not overlap, eg.
        // when it is switched off and straight back on
        this._micChain = Promise.resolve();

        // Gives up waiting for the device to start recording
        this._requestTimeoutId = 0;

        // Stops the microphone when no app has used it for a while
        this._idleTimer = new IdleTimer(
            IDLE_TIMEOUT_SECONDS,
            () => this._onIdleTimeout().catch(e => debug(e, this.device.name))
        );
        this._usageProc = null;
        this._usageCancellable = null;
        this._usageCheckId = 0;
        this._usageRetryId = 0;

        if (this.settings) {
            this._autoStopChangedId = this.settings.connect(
                'changed::auto-stop-mic',
                () => this._updateIdleWatch()
            );
        }
    }

    // Name of this device's virtual microphone in PulseAudio/PipeWire
    get _sourceName() {
        return `gsconnect_phone_mic_${this.device.id.replace(/\W+/g, '_')}`;
    }

    // Name of the null sink earlier versions created. It is never created
    // any more, but a leftover one is removed.
    get _legacySinkName() {
        return `gsconnect_mic_sink_${this.device.id.replace(/\W+/g, '_')}`;
    }

    // The FIFO the server reads the microphone's audio from
    get _fifoPath() {
        return GLib.build_filenamev([
            GLib.get_user_runtime_dir(),
            `${this._sourceName}.pcm`,
        ]);
    }

    get _sourceDescription() {
        // Quotes would end the description early
        return `${this.device.name} Microphone`.replace(/["\\]/g, '');
    }

    connected() {
        super.connected();
        this._updateActions();
        this._codecSync.connected();

        // A crashed or restarted shell leaves its virtual microphone behind
        this._serializeMic(() => this._unloadStaleModules())
            .catch(e => debug(e, this.device.name));
    }

    disconnected() {
        this._requested = false;
        this._clearRequestTimeout();
        this._stopReceiving();
        this._unloadVirtualMic();
        super.disconnected();
    }

    handlePacket(packet) {
        switch (packet.type) {
            case 'kdeconnect.micstream.codec':
                this._codecSync.handlePacket(packet);
                break;

            case 'kdeconnect.micstream':
                this._handleStream(packet);
                break;
        }
    }

    _updateActions() {
        const start = this.device.lookup_action('startMicStream');
        const stop = this.device.lookup_action('stopMicStream');
        const active = this._requested || this._receiving;

        if (start !== null)
            start.enabled = this.device.connected && !active;

        if (stop !== null)
            stop.enabled = this.device.connected && active;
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
     * Ask the device to start recording.
     */
    startMicStream() {
        if (this._requested || this._receiving || !this.device.connected)
            return;

        this._requested = true;
        this._updateActions();
        this._startRequestTimeout();

        this.device.sendPacket({
            type: 'kdeconnect.micstream.request',
            body: {
                start: true,
                sampleRate: this._getSetting('sample-rate', 48000),
                channels: 1,
            },
        });

        // Android may need a tap on the device before it starts recording
        this.device.showNotification({
            id: 'micstream-request',
            title: _('Phone Microphone'),
            body: _('If nothing happens, tap the KDE Connect notification on the device'),
            icon: new Gio.ThemedIcon({name: 'audio-input-microphone-symbolic'}),
        });
    }

    /**
     * Stop receiving and tell the device to stop recording.
     */
    stopMicStream() {
        if (!this._requested && !this._receiving)
            return;

        this._requested = false;
        this._clearRequestTimeout();
        this._stopReceiving();
        this._unloadVirtualMic();
        this.device.hideNotification('micstream-request');

        try {
            if (this.device.connected) {
                this.device.sendPacket({
                    type: 'kdeconnect.micstream.request',
                    body: {stop: true},
                });
            }
        } catch (e) {
            debug(e, this.device.name);
        }

        this._updateActions();
    }

    /**
     * Stop waiting for the device after a request. If the device never starts
     * recording (eg. nobody tapped the notification) the switch goes back off.
     */
    _startRequestTimeout() {
        this._clearRequestTimeout();

        this._requestTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            REQUEST_TIMEOUT_SECONDS,
            () => {
                this._requestTimeoutId = 0;

                if (this._requested && !this._receiving) {
                    this._requested = false;
                    this._updateActions();
                    this.device.hideNotification('micstream-request');
                    this.device.showNotification({
                        id: 'micstream-timeout',
                        title: _('Phone Microphone'),
                        body: _('The device did not start the microphone'),
                        icon: new Gio.ThemedIcon({name: 'audio-input-microphone-symbolic'}),
                    });
                }

                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _clearRequestTimeout() {
        if (this._requestTimeoutId > 0) {
            GLib.source_remove(this._requestTimeoutId);
            this._requestTimeoutId = 0;
        }
    }

    /**
     * Run `task` once every earlier load/unload of the virtual microphone has
     * finished.
     *
     * @param {Function} task - Async function to run
     * @returns {Promise<*>} The task's result
     */
    _serializeMic(task) {
        const result = this._micChain.then(task);

        // A failing task must not block the ones queued behind it
        this._micChain = result.catch(() => {});

        return result;
    }

    /**
     * Start pactl with its messages untranslated, some of its output is parsed.
     *
     * @param {string[]} args - Arguments for pactl
     * @returns {Gio.Subprocess} The running process, stdout is a pipe
     */
    _spawnPactl(args) {
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE |
                   Gio.SubprocessFlags.STDERR_SILENCE,
        });
        launcher.setenv('LC_MESSAGES', 'C', true);
        launcher.unsetenv('LANGUAGE');

        return launcher.spawnv(['pactl', ...args]);
    }

    /**
     * Run a pactl command and return its trimmed output.
     *
     * @param {string[]} args - Arguments for pactl
     * @returns {Promise<string>} The command's stdout
     */
    async _pactl(args) {
        const proc = this._spawnPactl(args);

        const [stdout] = await proc.communicate_utf8_async(null, null);

        if (!proc.get_successful())
            throw new Error(`pactl ${args[0]} failed`);

        return stdout.trim();
    }

    /**
     * Create this device's microphone input, unless it already exists in the
     * same format.
     *
     * @param {number} sampleRate - Sample rate of the incoming stream
     * @param {number} channels - Channel count of the incoming stream
     * @returns {Promise<void>} Resolves once the device is there
     */
    _ensureVirtualMic(sampleRate, channels) {
        return this._serializeMic(() => this._loadVirtualMic(sampleRate, channels));
    }

    /**
     * Unload the modules of this device's virtual microphone that this
     * plugin did not load itself.
     *
     * After the shell crashed or restarted the old microphone is still there,
     * but the module ids are lost, so it would never be unloaded. Find the
     * modules by their names instead. The names belong to this device only,
     * so another device's microphone is never matched.
     *
     * @returns {Promise<void>} Resolves once the leftovers are gone
     */
    async _unloadStaleModules() {
        const out = await this._pactl(['list', 'short', 'modules']);
        const modules = out.split('\n').filter(Boolean).map(line => line.split('\t'));

        // The source comes first, the legacy source depends on the legacy sink
        const wanted = [
            ['module-pipe-source', `source_name=${this._sourceName}`],
            ['module-remap-source', `source_name=${this._sourceName}`],
            ['module-null-sink', `sink_name=${this._legacySinkName}`],
        ];

        for (const [moduleType, arg] of wanted) {
            for (const [id, type, args = ''] of modules) {
                // Ours is unloaded by _unloadVirtualMic()
                if (type !== moduleType || this._modules.includes(id))
                    continue;

                if (!args.replace(/["']/g, '').split(/\s+/).includes(arg))
                    continue;

                try {
                    await this._pactl(['unload-module', id]);
                } catch (e) {
                    debug(e, this.device.name);
                }
            }
        }
    }

    async _loadVirtualMic(sampleRate, channels) {
        const format = `${sampleRate}/${channels}`;
        const sources = await this._pactl(['list', 'short', 'sources']);

        // Already loaded by this plugin
        if (this._modules.length > 0 &&
            sources.split('\n').some(line => line.split('\t')[1] === this._sourceName)) {
            if (this._micFormat === format)
                return;

            // The format of a pipe-source cannot be changed, load it again
            await this._unloadModules();
        }

        // Anything else with these names is a leftover: remove it so the new
        // module is ours and gets unloaded again
        await this._unloadStaleModules();

        const sourceId = await this._pactl([
            'load-module', 'module-pipe-source',
            `source_name=${this._sourceName}`,
            `file="${this._fifoPath}"`,
            'format=s16le',
            `rate=${sampleRate}`,
            `channels=${channels}`,
            `source_properties=device.description="${this._sourceDescription}"`,
        ]);
        this._modules.push(sourceId);
        this._micFormat = format;

        await this._applyGain();
    }

    /**
     * Raise the volume of the virtual microphone. The phone's microphone is
     * often quiet, so the other side of a call hears it too softly at 100%.
     * The `gain` setting is the volume in percent.
     *
     * @returns {Promise<void>} Resolves once the volume is set (or given up on)
     */
    async _applyGain() {
        const gain = Math.max(50, Math.min(1000, this._getSetting('gain', 200)));

        // The source can take a moment to show up after the module is loaded
        for (let attempt = 0; attempt < 5; attempt++) {
            try {
                await this._pactl(['set-source-volume', this._sourceName, `${gain}%`]);
                return;
            } catch (e) {
                if (attempt === 4) {
                    debug(e, this.device.name);
                    return;
                }

                await new Promise(resolve => {
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                        resolve();
                        return GLib.SOURCE_REMOVE;
                    });
                });
            }
        }
    }

    /**
     * Remove this device's microphone input again.
     *
     * @returns {Promise<void>} Resolves once the device is gone
     */
    _unloadVirtualMic() {
        return this._serializeMic(() => this._unloadModules());
    }

    /**
     * Unload the modules this plugin loaded. Must only run inside
     * `_serializeMic()`.
     *
     * @returns {Promise<void>} Resolves once the modules are gone
     */
    async _unloadModules() {
        const ids = this._modules.splice(0).reverse();
        this._micFormat = null;

        for (const id of ids) {
            try {
                await this._pactl(['unload-module', id]);
            } catch (e) {
                debug(e, this.device.name);
            }
        }
    }

    /**
     * Write an incoming mic stream into the virtual microphone.
     *
     * @param {Core.Packet} packet - A `kdeconnect.micstream` packet
     */
    async _handleStream(packet) {
        if (!packet.hasPayload())
            return;

        const sampleRate = packet.body.sampleRate ?? 48000;
        const channels = packet.body.channels ?? 1;

        const encoding = packet.body.encoding ?? Opus.ENCODING_PCM;

        if (encoding !== Opus.ENCODING_PCM && encoding !== Opus.ENCODING_OPUS) {
            this.device.rejectTransfer(packet);
            return;
        }

        const opus = encoding === Opus.ENCODING_OPUS;

        // Opus needs GStreamer. Without it the stream cannot be played, so
        // refuse it and tell the device to stop (the switch goes back off).
        if (opus && !await Opus.isAvailable()) {
            this.device.rejectTransfer(packet);
            this._requested = false;
            this._clearRequestTimeout();
            this.device.hideNotification('micstream-request');

            this.device.showNotification({
                id: 'micstream-error',
                title: _('Phone Microphone'),
                body: _('The device sends Opus, which needs GStreamer ' +
                        '(gst-launch-1.0 with the opus and rtp plugins). ' +
                        'Install it, or set the microphone codec to PCM.'),
                icon: new Gio.ThemedIcon({name: 'dialog-error-symbolic'}),
            });

            try {
                if (this.device.connected) {
                    this.device.sendPacket({
                        type: 'kdeconnect.micstream.request',
                        body: {stop: true},
                    });
                }
            } catch (e) {
                debug(e, this.device.name);
            }

            this._updateActions();
            return;
        }

        // A new stream replaces the current one
        this._stopReceiving();

        this._requested = false;
        this._clearRequestTimeout();
        this._receiving = true;
        const cancellable = new Gio.Cancellable();
        this._receiveCancellable = cancellable;
        this._updateActions();
        this.device.hideNotification('micstream-request');

        let proc = null;

        try {
            await this._ensureVirtualMic(sampleRate, channels);

            // Copy the PCM stream into the microphone's FIFO. The server keeps
            // the FIFO open, so this does not block. An Opus stream is
            // decoded to PCM on the way.
            const copy = opus
                ? Opus.decoderArgv(channels)
                : ['cat'];

            proc = new Gio.Subprocess({
                argv: [
                    'sh', '-c', 'fifo=$1; shift; exec "$@" > "$fifo"', 'sh',
                    this._fifoPath,
                    ...copy,
                ],
                flags: Gio.SubprocessFlags.STDIN_PIPE,
            });
            proc.init(null);
            this._proc = proc;

            if (this._receiveCancellable === cancellable)
                this._updateIdleWatch();

            // The stream has no known length (payloadSize is -1), it ends when
            // the device closes the payload connection or we cancel
            await this.device.channel.download(
                packet,
                proc.get_stdin_pipe(),
                cancellable
            );
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                debug(e, this.device.name);

            // The packet's payload was never fetched
            if (proc === null)
                this.device.rejectTransfer(packet);

            if (e.message?.includes('No such file')) {
                this.device.showNotification({
                    id: 'micstream-error',
                    title: _('Phone Microphone'),
                    body: _('pactl was not found. Install pulseaudio-utils.'),
                    icon: new Gio.ThemedIcon({name: 'dialog-error-symbolic'}),
                });
            }
        } finally {
            // A newer stream may already have replaced this one
            if (this._receiveCancellable === cancellable) {
                this._stopReceiving();

                // The stream ended (the device stopped it, or the connection
                // dropped): the microphone is off, so remove the input device
                this._unloadVirtualMic();
            } else if (proc !== null) {
                proc.force_exit();
            }
        }
    }

    get _autoStop() {
        return this._getSetting('auto-stop-mic', false);
    }

    /**
     * Watch for apps using the microphone while it is on and the
     * `auto-stop-mic` setting is on, and stop watching otherwise.
     */
    _updateIdleWatch() {
        if (this._receiving && this._autoStop)
            this._startUsageWatch();
        else
            this._stopUsageWatch();
    }

    /**
     * Listen to the audio server's events: an app starting or stopping to
     * record is a source-output appearing or disappearing. This costs nothing
     * while no app records.
     */
    _startUsageWatch() {
        if (this._usageProc !== null)
            return;

        try {
            const proc = this._spawnPactl(['subscribe']);
            const cancellable = new Gio.Cancellable();
            const reader = new Gio.DataInputStream({
                base_stream: proc.get_stdout_pipe(),
            });

            this._usageProc = proc;
            this._usageCancellable = cancellable;

            this._readUsageEvents(proc, reader, cancellable)
                .catch(e => debug(e, this.device.name));
        } catch (e) {
            debug(e, this.device.name);
            return;
        }

        // How things are right now is the starting point
        this._checkUsage();
    }

    _stopUsageWatch() {
        this._idleTimer.stop();

        if (this._usageCheckId > 0) {
            GLib.source_remove(this._usageCheckId);
            this._usageCheckId = 0;
        }

        if (this._usageRetryId > 0) {
            GLib.source_remove(this._usageRetryId);
            this._usageRetryId = 0;
        }

        if (this._usageCancellable !== null) {
            this._usageCancellable.cancel();
            this._usageCancellable = null;
        }

        if (this._usageProc !== null) {
            try {
                this._usageProc.force_exit();
            } catch (e) {
                debug(e, this.device.name);
            }

            this._usageProc = null;
        }
    }

    /**
     * Read `pactl subscribe` and re-check the recording apps whenever a
     * source-output changes.
     *
     * @param {Gio.Subprocess} proc - The `pactl subscribe` process
     * @param {Gio.DataInputStream} reader - Its stdout
     * @param {Gio.Cancellable} cancellable - Cancelled when watching stops
     * @returns {Promise<void>} Resolves when the process has ended
     */
    async _readUsageEvents(proc, reader, cancellable) {
        try {
            for (;;) {
                const [line] = await reader.read_line_async(
                    GLib.PRIORITY_DEFAULT, cancellable);

                if (line === null || line === undefined)
                    break;

                if (line.includes('source-output'))
                    this._scheduleUsageCheck();
            }
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                debug(e, this.device.name);
        } finally {
            // Ended by itself (eg. the audio server restarted), not because
            // we stopped watching: try again a bit later
            if (this._usageProc === proc) {
                this._usageProc = null;
                this._usageCancellable = null;

                this._usageRetryId = GLib.timeout_add_seconds(
                    GLib.PRIORITY_DEFAULT,
                    5,
                    () => {
                        this._usageRetryId = 0;
                        this._updateIdleWatch();

                        return GLib.SOURCE_REMOVE;
                    }
                );
            }
        }
    }

    /**
     * Events come in bursts, look at the apps once after they settled.
     */
    _scheduleUsageCheck() {
        if (this._usageCheckId > 0)
            GLib.source_remove(this._usageCheckId);

        this._usageCheckId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            500,
            () => {
                this._usageCheckId = 0;
                this._checkUsage();

                return GLib.SOURCE_REMOVE;
            }
        );
    }

    /**
     * Start or reset the idle countdown depending on whether an app is
     * recording from the virtual microphone.
     *
     * @returns {Promise<void>} Resolves once the timer is updated
     */
    async _checkUsage() {
        const proc = this._usageProc;

        if (proc === null)
            return;

        let inUse = true;

        try {
            inUse = await this._micInUse();
        } catch (e) {
            // When in doubt do not count down
            debug(e, this.device.name);
        }

        // Watching was stopped or restarted in the meantime
        if (this._usageProc !== proc)
            return;

        if (inUse)
            this._idleTimer.busy();
        else
            this._idleTimer.idle();
    }

    /**
     * Whether any app is recording from this device's virtual microphone.
     * Level meters (the sound settings, volume control) do not count.
     *
     * @returns {Promise<boolean>} True if an app has the microphone open
     */
    async _micInUse() {
        const sources = await this._pactl(['list', 'short', 'sources']);
        const ours = sources.split('\n').filter(Boolean)
            .map(line => line.split('\t'))
            .find(row => row[1] === this._sourceName)?.[0];

        // Not there (yet): nothing to judge
        if (ours === undefined)
            return true;

        const out = await this._pactl(['list', 'source-outputs']);

        for (const block of out.split(/\n(?=Source Output #)/)) {
            if (block.match(/^\s*Source:\s*(\d+)\s*$/m)?.[1] !== ours)
                continue;

            if (/media\.name = "peak detect"/i.test(block))
                continue;

            return true;
        }

        return false;
    }

    /**
     * No app used the microphone for the whole period: stop it, the same as
     * Stop Phone Microphone.
     */
    async _onIdleTimeout() {
        if (!this._receiving || !this._autoStop)
            return;

        // The events may have been missed, look once more before stopping
        let inUse = true;

        try {
            inUse = await this._micInUse();
        } catch (e) {
            debug(e, this.device.name);
        }

        if (!this._receiving || !this._autoStop)
            return;

        if (inUse) {
            this._idleTimer.busy();
            return;
        }

        this.device.showNotification({
            id: 'micstream-idle',
            title: _('Phone Microphone'),
            body: _('Stopped because no app used the microphone for 10 minutes'),
            icon: new Gio.ThemedIcon({name: 'audio-input-microphone-symbolic'}),
        });

        this.stopMicStream();
    }

    _stopReceiving() {
        this._receiving = false;
        this._stopUsageWatch();

        if (this._receiveCancellable !== null) {
            this._receiveCancellable.cancel();
            this._receiveCancellable = null;
        }

        if (this._proc !== null) {
            try {
                this._proc.force_exit();
            } catch (e) {
                debug(e, this.device.name);
            }

            this._proc = null;
        }

        this._updateActions();
    }

    destroy() {
        this._codecSync.destroy();

        if (this._autoStopChangedId) {
            this.settings.disconnect(this._autoStopChangedId);
            this._autoStopChangedId = 0;
        }

        this._requested = false;
        this._clearRequestTimeout();
        this._stopReceiving();
        this._unloadVirtualMic();
        super.destroy();
    }
});

export default MicStreamPlugin;
