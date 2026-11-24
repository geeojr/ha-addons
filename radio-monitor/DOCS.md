# Radio Monitor Player

Listens to a Radio Monitor switch the way one of its phone apps does, and plays the calls on the
speakers you choose as **announcements** - the same way a spoken weather alert is played: music
that is playing is turned down for the call and comes back after it.

Needs the **Mosquitto broker** add-on (or another MQTT broker set up in Home Assistant) for the
entities. Without one the panel still works.

## Pairing

1. Open the panel (sidebar **Radio**) and give the address of the switch, for example
   `http://192.168.1.10:3100`. The panel shows a six-letter code.
2. In the switch's web app, signed in, open **Settings → Phones and apps** and type the code.
3. The panel connects. The player is listed at the switch under **More → Apps and profiles**,
   where you choose which channels it has (its app profile) and can switch it off or remove it.

A newly paired player starts quiet: mode **Scan**, every channel off, not listening.

## Using it

| | |
|---|---|
| **Listening** | On: calls on the channels that are switched on are played. Off: nothing is. |
| **Channels** | One switch each. Only the channels the switch has given this player are listed, in the switch's order. In the panel each also has its place in line: Scan, Priority, Live, Mute. |
| **Mode** | *Scan*: one call at a time, each to its end; Live channels first, then Priority, then the rest. *Hybrid*: the same, and a Live channel goes ahead of everything waiting. *Live*: only the Live channels. |
| **Pause** | Holds everything; calls wait at the switch and are played in turn afterwards. |
| **Skip / Catch up** | Leave the next call / every call that is waiting. A clip already on the speakers plays out. |
| **Speakers** | Any media player that can play announcements, and media player groups. A speaker that is also in a chosen group is not played twice. |
| **Announcement volume** | 0 leaves each speaker's own announcement volume. |

### Two ways of playing

*How calls are played → Play calls*:

- **As announcements, over what is playing** (the default). Each call is a clip played like a
  spoken alert: music is turned down for it and comes back after. One clip at a time; a call is
  heard after it has ended.
- **As a live stream, in place of what is playing.** The add-on makes one endless MP3 stream -
  calls as they happen, silence between them - and the chosen speakers play it like a radio
  station. Calls are heard as they are spoken (a speaker is a few seconds behind, its own
  buffering), a Live channel really cuts in, and nothing is cut into clips. But the stream is the
  speakers' source: music that was playing stops, and playing something else on a speaker takes
  it off the stream. Switching *Listening* on starts the stream on the chosen speakers and
  switching it off stops them; *Start the stream on the speakers again* puts a speaker back.
  The stream's address (shown in the log) can also be played by anything else on the network.

The rest of this section is about announcements.

### One call at a time

A speaker plays one announcement at a time and it cannot be mixed or cut. So every call becomes
one clip, and clips are played strictly one after another. While the speakers are still sounding
a clip, the switch is asked to hold the next call (the same hold the phone app uses while you
talk), so the player never falls behind and nothing is lost.

That is also the limit of **Hybrid** here: a Live channel is played ahead of everything waiting
and interrupts a call at the switch, but on the speakers it starts when the clip that is sounding
has finished - it cannot break into it.

### When a call starts playing

By default a call is announced **while it is still going on**: as soon as it holds a second of
audio, with the speakers fed the rest as it arrives. On Sonos speakers that is under two seconds
behind the radio (heard on the owner's, 2026-11-24).

A speaker that cannot play a clip that is still being made stays silent on such a call. **Test
sound, made as it plays** in the panel tells you: six beeps a second apart, starting within two
or three seconds. If you hear nothing, set *Start playing a call* to *when it has ended*: the
speakers are then given a complete file, a call is heard after it is over, and a transmission
that goes on and on (a weather broadcast) is cut into clips of 30 seconds (*Longest clip*).

How far the music is turned down for a call is the speaker's own doing; there is no setting for
it here or in Home Assistant. *Announcement volume* sets how loud the call is.

Both test buttons say whether the speaker came for the sound at all.

Other settings (panel, *How calls are played*):

| | |
|---|---|
| Shortest call played | A call shorter than this (1 s) is not announced: a key-up with nothing said would turn the music down for nothing. |
| Silence before each call | 300 ms, so the first word is not lost while the speaker turns the music down. |
| Speaker start-up allowance | How long a speaker takes to start a clip after fetching it (400 ms). Used to work out when the speakers are free again. Raise it if the start of a call is cut off by the next one. |
| Loudness change | dB added to every call. |

## Entities

Device **Radio Monitor**, by MQTT discovery:

| Entity | |
|---|---|
| `switch.radio_monitor_listening` | Listening on / off |
| `switch.radio_monitor_pause` | Pause |
| `select.radio_monitor_mode` | Scan / Hybrid / Live |
| `button.radio_monitor_skip`, `button.radio_monitor_catch_up` | |
| `number.radio_monitor_announcement_volume` | 0-100 |
| `switch.radio_monitor_channel_<name>` | One per channel |
| `switch.radio_monitor_speaker_<name>` | One per speaker or group |
| `sensor.radio_monitor_now_playing` | The channel on the speakers, or `Idle`. Attributes: `channel`, `talkgroup`, `talker`, `encrypted`, `since` |
| `sensor.radio_monitor_last_call` | The last call played. Attributes: `channel`, `talkgroup`, `talker`, `at` |
| `sensor.radio_monitor_calls_waiting` | Calls waiting their turn |
| `binary_sensor.radio_monitor_switch` | Connected to the switch |

**Make a dashboard** in the panel adds a *Radio Monitor* dashboard to the sidebar with what is
playing, the controls, the channels and the speakers. It is rewritten when the channels or
speakers change, so changes made to it by hand are lost; build your own from the entities if you
want something different.

## The network

The speakers fetch each call's audio from this add-on, at port **7130** of the Home Assistant
machine. That port serves only the audio, under addresses that cannot be guessed and stop
working three minutes after the call. The panel and its controls answer only to Home Assistant
itself (the sidebar panel) and to other add-ons on the same machine.

Option `clip_host`: the address the speakers should use for this machine, if the one found
automatically is wrong (several networks).

## Limits

- One announcement at a time: two calls at once are played one after the other.
- A clip that has started cannot be stopped; Skip and listening off take effect at the next call.
- Speakers in different rooms each fetch and start the clip by themselves, so they are not
  exactly in step.
- No talking, no messages, no alerts or pages - listening only.
