// SPDX-FileCopyrightText: GSConnect Developers https://github.com/GSConnect
//
// SPDX-License-Identifier: GPL-2.0-or-later

import Gio from 'gi://Gio';

/**
 * Opus support for the audio stream plugins.
 *
 * An Opus stream has no container, it uses the framing of RFC 4571: every
 * 20 ms Opus packet is an RTP packet (payload type 96, 48000 Hz clock),
 * preceded by its length as a 16 bit big endian number. Opus always runs at
 * 48000 Hz here.
 *
 * The encoding and decoding is done by `gst-launch-1.0` (GStreamer), with
 * raw PCM on stdin and framed Opus on stdout, or the other way round. So
 * plugin code only has to connect pipes, the same as for PCM. GStreamer is
 * only needed while Opus is used (Debian/Ubuntu: gstreamer1.0-tools,
 * gstreamer1.0-plugins-base and gstreamer1.0-plugins-good).
 */

export const SAMPLE_RATE = 48000;

export const CODEC_PCM = 'pcm';
export const CODEC_OPUS = 'opus';

export const ENCODING_PCM = 'pcm_s16le';
export const ENCODING_OPUS = 'opus';

// What the pipelines below need
const ELEMENTS = [
    'rawaudioparse', 'audioconvert', 'opusenc', 'rtpopuspay', 'rtpstreampay',
    'rtpstreamdepay', 'rtpopusdepay', 'opusdec',
];

export const MISSING_MESSAGE = _('Opus needs GStreamer (gst-launch-1.0 with ' +
    'the opus and rtp plugins). Using PCM instead.');


/**
 * Make sure a codec setting holds a known value.
 *
 * @param {string} value - The value of a `codec` setting
 * @returns {string} `CODEC_OPUS` or `CODEC_PCM`
 */
export function normalizeCodec(value) {
    return value === CODEC_OPUS ? CODEC_OPUS : CODEC_PCM;
}


let _available = false;

/**
 * Check that GStreamer and the elements for Opus are installed. A positive
 * answer is remembered, a negative one is checked again next time, so
 * installing the packages works without restarting the service.
 *
 * @returns {Promise<boolean>} Whether Opus can be used
 */
export async function isAvailable() {
    if (_available)
        return true;

    try {
        const proc = new Gio.Subprocess({
            argv: [
                'sh', '-c',
                'command -v gst-launch-1.0 >/dev/null || exit 1; ' +
                'for e in "$@"; do gst-inspect-1.0 --exists "$e" || exit 1; done',
                'sh', ...ELEMENTS,
            ],
            flags: Gio.SubprocessFlags.STDOUT_SILENCE |
                   Gio.SubprocessFlags.STDERR_SILENCE,
        });
        proc.init(null);

        await proc.wait_check_async(null);
        _available = true;
    } catch {
        _available = false;
    }

    return _available;
}


/**
 * The command that turns raw PCM (signed 16 bit little endian, 48000 Hz) on
 * stdin into framed Opus on stdout.
 *
 * @param {number} channels - Number of channels, 1 or 2
 * @param {number} bitrate - Bitrate in bits per second
 * @returns {string[]} The command
 */
export function encoderArgv(channels, bitrate) {
    return [
        'gst-launch-1.0', '-q',
        'fdsrc', 'fd=0', '!',
        // Reads from a pipe can end anywhere, this keeps whole frames
        'rawaudioparse', 'use-sink-caps=false', 'format=pcm',
        'pcm-format=s16le', `sample-rate=${SAMPLE_RATE}`,
        `num-channels=${channels}`, '!',
        'audioconvert', '!',
        'opusenc', `bitrate=${bitrate}`, 'frame-size=20',
        'audio-type=generic', '!',
        'rtpopuspay', '!',
        'rtpstreampay', '!',
        'fdsink', 'fd=1', 'sync=false',
    ];
}


/**
 * The command that turns framed Opus on stdin into raw PCM (signed 16 bit
 * little endian, 48000 Hz) on stdout.
 *
 * @param {number} channels - Number of channels of the PCM, 1 or 2
 * @returns {string[]} The command
 */
export function decoderArgv(channels) {
    return [
        'gst-launch-1.0', '-q',
        'fdsrc', 'fd=0', '!',
        'application/x-rtp-stream', '!',
        'rtpstreamdepay', '!',
        'application/x-rtp,media=audio,clock-rate=48000,encoding-name=OPUS,payload=96', '!',
        'rtpopusdepay', '!',
        'opusdec', '!',
        'audioconvert', '!',
        `audio/x-raw,format=S16LE,rate=${SAMPLE_RATE},channels=${channels}`, '!',
        'fdsink', 'fd=1', 'sync=false',
    ];
}


/**
 * Keeps the `codec` setting of a plugin equal on the computer and on the
 * device: a change made here is sent over, a change made on the device is
 * stored here (and the preferences window follows, it is bound to the
 * setting). When the computer connects it asks for the device's value, so the
 * value on the device wins then.
 *
 * Packet body: `codec` ('pcm' or 'opus') sets the value, `request: true` asks
 * for it.
 */
export class CodecSync {

    /**
     * @param {object} plugin - The plugin with the `codec` setting
     * @param {string} packetType - The packet type that carries the setting
     */
    constructor(plugin, packetType) {
        this._plugin = plugin;
        this._type = packetType;

        // The value the device is known to have, so a value that came from
        // it is not sent back
        this._peerCodec = null;

        this._changedId = 0;

        if (plugin.settings) {
            this._changedId = plugin.settings.connect(
                'changed::codec',
                () => this._onChanged()
            );
        }
    }

    /**
     * The codec to use for the stream this computer sends or receives.
     *
     * @returns {string} `CODEC_OPUS` or `CODEC_PCM`
     */
    get codec() {
        try {
            if (this._plugin.settings)
                return normalizeCodec(this._plugin.settings.get_string('codec'));
        } catch (e) {
            debug(e, this._plugin.device.name);
        }

        return CODEC_PCM;
    }

    /**
     * Ask the device for its value. Call when the device connects.
     */
    connected() {
        this._peerCodec = null;
        this._send({request: true});
    }

    /**
     * Handle a codec packet.
     *
     * @param {object} packet - A packet of the codec type
     */
    handlePacket(packet) {
        if (packet.type !== this._type || !this._plugin.settings)
            return;

        if (packet.body.request) {
            this._peerCodec = this.codec;
            this._send({codec: this.codec});
            return;
        }

        const codec = packet.body.codec;

        if (codec !== CODEC_PCM && codec !== CODEC_OPUS)
            return;

        this._peerCodec = codec;

        if (codec !== this.codec)
            this._plugin.settings.set_string('codec', codec);
    }

    _onChanged() {
        if (this.codec === this._peerCodec)
            return;

        this._peerCodec = this.codec;
        this._send({codec: this.codec});
    }

    _send(body) {
        try {
            if (this._plugin.device.connected) {
                this._plugin.device.sendPacket({
                    type: this._type,
                    body: body,
                });
            }
        } catch (e) {
            debug(e, this._plugin.device.name);
        }
    }

    destroy() {
        if (this._changedId) {
            this._plugin.settings.disconnect(this._changedId);
            this._changedId = 0;
        }
    }
}
