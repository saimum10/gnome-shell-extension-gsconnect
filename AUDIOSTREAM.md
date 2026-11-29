<!--
SPDX-FileCopyrightText: GSConnect Developers https://github.com/GSConnect

SPDX-License-Identifier: GPL-2.0-or-later
-->

# Audio streaming extensions

Custom KDE Connect protocol extensions. Stock KDE Connect ignores these packet types.
Both use the normal KDE Connect payload socket (TLS, ports 1739-1764) with an
endless payload (`payloadSize = -1`) of raw PCM (signed 16 bit little endian) or Opus, see
[Codecs](#codecs-pcm-or-opus). PCM is the default.

## On/off switches

Speaker and microphone are two independent switches. Both are **off by default, every time the
device connects**: nothing streams and no virtual device exists while a switch is off.

| | Computer (GSConnect) | Device (Android) |
|---|---|---|
| Speaker | menu: *Play Audio on Phone* / *Stop Audio on Phone* | device page: switch *Play PC audio here* |
| Microphone | menu: *Use Phone Microphone* / *Stop Phone Microphone* | device page: switch *Use as PC microphone* |

Either side can switch a feature on or off and the other side follows, so both always show the
real state. A switch turns itself off when its stream ends or the device disconnects. If a request
is not answered (15 s on the device, 20 s on the computer) the switch goes back off.
When the computer starts the speaker stream it waits 15 s for the device to connect to the payload
socket. If it does not, the stream is cancelled, the device is told to stop and the computer keeps
playing on its normal output.

If the shell crashes or restarts while a switch is on, the virtual device stays behind and its
module id is lost. GSConnect therefore looks for leftover modules by their sink/source name when the
device connects and again before it creates a new virtual device, and unloads them.

## Stop when unused (optional)

Two more switches, in the device preferences under *Sharing*, both **off by default**. They are
independent and each has its own 10 minute countdown:

* *Stop phone microphone if unused for 10 min*: when no app on the computer has recorded from the
  virtual microphone for 10 minutes, GSConnect does the same as *Stop Phone Microphone* (sends the
  `stop` request to the device). Any app that records from it resets the countdown. Level meters
  (the sound settings, volume control) do not count as apps.
* *Stop phone speaker if unused for 10 min*: when no sound has gone through the streamed output for
  10 minutes (nothing is playing, or only silence is), GSConnect does the same as *Stop Audio on
  Phone*. Any sound resets the countdown.

Cost on the computer: nothing runs while a switch is off or its stream is off. For the microphone
a `pactl subscribe` process waits for recording apps to appear or disappear (no polling). For the
speaker a second `parec` captures the same source as 16 kHz mono, only to read its level (about
32 KB/s). A timer only exists while the stream is idle. If the monitoring itself fails, the stream
is never stopped because of it.

The settings are `auto-stop-mic` (MicStream plugin) and `auto-stop-speaker` (AudioStream plugin).

## Codecs (PCM or Opus)

Speaker and microphone each have a `codec` setting: `pcm` (default, uncompressed, about 1.5 Mbit/s
for the stereo speaker stream) or `opus` (compressed, 96 kbit/s for the speaker and 32 kbit/s for
the microphone). They are independent, eg. Opus for the speaker and PCM for the microphone.

* Computer: device preferences under *Sharing*, *Phone speaker codec* and *Phone microphone codec*
  (settings `codec` of the AudioStream and MicStream plugins).
* Device: the settings screen of the *Audio stream* plugin (speaker codec) and of the *Phone
  microphone* plugin (microphone codec).
* **Both sides keep the setting equal**: change it on one and the other follows, the same as with
  the on/off switches. The computer asks for the device's value when it connects, so the value on
  the device wins then. A change made while the device is not connected is replaced by the
  device's value the next time it connects.
* The sender encodes, the receiver decodes by the `encoding` field of the stream packet, so a
  stream always plays, whatever the receiver's own setting is. A change applies to the next
  stream, not to one that is running.

| Direction | Type | Body |
|---|---|---|
| computer <-> device | `kdeconnect.audiostream.codec` | `codec` (`pcm` or `opus`) sets the speaker codec on the other side; `request: true` asks for it |
| computer <-> device | `kdeconnect.micstream.codec` | the same for the microphone codec |

**Opus on the wire**: `encoding` is `opus`, `sampleRate` is always 48000. There is no container.
It is the framing of RFC 4571: every 20 ms Opus packet is an RTP packet (version 2, payload type
96, 48000 Hz clock, no extensions) preceded by its length as a 16 bit big endian number.

* Computer: GStreamer (`gst-launch-1.0`) does the encoding and decoding. For the speaker,
  `parec` -> `gst-launch-1.0` (`opusenc`, `rtpopuspay`, `rtpstreampay`) -> device. For the
  microphone, device -> `gst-launch-1.0` (`rtpstreamdepay`, `rtpopusdepay`, `opusdec`) -> the
  virtual microphone. Nothing else changes, the audio server still gets raw PCM.
* Device: Android's `MediaCodec`, so no extra library. Decoding (speaker) works on every supported
  Android version. Encoding (microphone) is only there from Android 10. Echo cancellation happens
  before encoding.
* If a side cannot do Opus the stream is PCM and the user is told, the setting is not changed:
  * computer without GStreamer (or without the opus/rtp plugins) and Opus chosen for the
    speaker: the speaker stream is PCM, with a notification;
  * Android 9 or older, or a device without an Opus encoder, and Opus chosen for the microphone:
    the microphone stream is PCM;
  * computer without GStreamer receiving an Opus microphone stream: the stream is refused, the
    device is told to stop, and a notification asks to install GStreamer or to choose PCM.

## Computer audio -> device speaker (`audiostream`)

| Direction | Type | Body | Payload |
|---|---|---|---|
| computer -> device | `kdeconnect.audiostream` | `sampleRate` (48000), `channels` (2), `encoding` (`pcm_s16le` or `opus`) | PCM or Opus stream |
| computer -> device | `kdeconnect.audiostream` | `stop: true` | none |
| device -> computer | `kdeconnect.audiostream.request` | `start: true` | none |
| device -> computer | `kdeconnect.audiostream.request` | `stop: true` | none |

Computer (GSConnect): when the speaker is switched on it creates a virtual output
"<device> Speaker" (`module-null-sink`) and captures its monitor with `parec`. Only once the device
has connected to the stream does it make the virtual output the default output (playing streams
are moved over); until then the computer's sound is untouched. Switching off restores the previous
output and removes the virtual output. Both can be turned off with the `virtual-sink` and `switch-output` plugin
settings, in which case the monitor of the default output (`@DEFAULT_MONITOR@`) is streamed instead.
Device (Android): `AudioTrack` playback (low latency mode on Android 8+) with audio focus, Wi-Fi
and wake lock. Old audio is dropped when more than 200 ms is waiting to be played.

## Device microphone -> computer (`micstream`)

| Direction | Type | Body | Payload |
|---|---|---|---|
| device -> computer | `kdeconnect.micstream` | `sampleRate`, `channels` (1), `encoding` (`pcm_s16le` or `opus`) | PCM or Opus stream |
| computer -> device | `kdeconnect.micstream.request` | `start: true`, optional `sampleRate`, `channels` | none |
| computer -> device | `kdeconnect.micstream.request` | `stop: true` | none |

The device may also start streaming on its own (switch on the device page); the computer then
treats the microphone as switched on.

Computer (GSConnect): when the stream starts it creates a virtual input "<device name> Microphone"
(a single `module-pipe-source` that reads raw PCM from a FIFO) and writes the stream into it. No
output device is created, so nothing extra appears in the Output list of the sound settings and
nothing can be played into the microphone by mistake. The input is removed again when the stream
ends. Like the virtual output of the speaker, its source and FIFO are named after the device id
(`gsconnect_phone_mic_<id>`), so several paired devices can use their microphones at the same time
without affecting each other.
The input volume is set to the `gain` setting (percent, default 200) when the microphone starts, because
phone microphones are usually quiet. Change it with
`gsettings --schemadir ~/.local/share/gnome-shell/extensions/gsconnect@andyholmes.github.io/schemas set org.gnome.Shell.Extensions.GSConnect.Plugin.MicStream:/org/gnome/shell/extensions/gsconnect/device/<id>/plugin/micstream/ gain 300`.
Device (Android): `AudioRecord` inside `MicStreamService`, a foreground service of type
`microphone`. Android only lets an app start recording while it is visible or after the user
taps a notification, so a `start` request that arrives while the app is in the background
shows a notification that has to be tapped.

## Phone calls

* Microphone: while a call rings or is active, or Android silences the recording (it does that
  during calls), the stream stays open but only zeros are sent, so nothing of the call reaches the
  computer. The computer is not notified and just hears silence. When the call is over the audio
  continues by itself.
* Speaker: a short focus loss (notification, call on most phones) pauses playback and resumes
  it. If the phone app takes the audio focus permanently for a call, playback waits and resumes
  when the call ends. If no call shows up within 2 seconds the stream is stopped, as before.
* Not tested on real devices or with every dialer. If Android invalidates the recorder after a
  call, the microphone stream ends and has to be started again.

## Requirements

Computer: `sudo apt install pulseaudio-utils` (`parec`, `pactl`; also with PipeWire
through pipewire-pulse). For Opus also `sudo apt install gstreamer1.0-tools
gstreamer1.0-plugins-base gstreamer1.0-plugins-good` (only used while Opus is chosen). Device:
Android 6+, RECORD_AUDIO permission for the microphone; Android 10+ to send the microphone as Opus.

## Known limitations

There is no clock drift correction, but
the speaker stream cannot build up a delay: the device drops the oldest audio when more than 200 ms
is waiting to be played (down to 100 ms), so a network stall or a fast sender clock costs a short
cut instead of a lasting delay. With
several paired devices each gets its own virtual output and its own virtual microphone, but only one
stream can own the default output.
