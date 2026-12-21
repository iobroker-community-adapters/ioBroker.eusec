# Configuration

Please create a separate Eufy account to which you share your devices with admin rights.
The minimal configuration requires that you enter a username and a password.
See below for more configuration parameters.

## General settings

  ![General configuration page](_media/en/config01.png)

  | Configuration parameter | Description |
  | - | - |
  | Username | Your Eufy account username |
  | Password | Your Eufy account password |
  | Polling interval (min) | The data is retrieved from the Eufy Cloud again every x minutes: 1 to 1440, default 10. A value edited in the instance object is rounded to whole minutes and limited to that range; 0, a negative value or one that is no number gives the default. Both write a warning to the log. |
  | Time in seconds before event reset | Time in seconds before a motion event, person detected event, etc. is reset |
  | Alarm sound duration (sec) | Time in seconds after the triggered alarm is silenced. |
  | P2P connection type | Choose which P2P connection you prefer. |
  | Accept incoming invitations | Share invitation are automatically accepted if enabled. |
  | Battery devices that stay connected | Standalone battery devices on permanent power (power supply or solar panel), picked from a list, see "Device lists" below. Their P2P connection is not closed 30 seconds after the last command, so commands and livestreams start without reconnecting first. Drains the battery of a device that is not on permanent power. |
  | Excluded devices | Devices and stations this instance ignores, picked from a list, see "Device lists" below. It creates no states for them, processes none of their events, downloads none of their pictures and does not connect to them. Excluding a HomeBase excludes every device connected to it; a standalone device is its own station. States of a device that is excluded later are deleted on the next start. Useful when two ioBroker installations share one Eufy account, for example one at home and one in a motorhome on mobile data. A separate Eufy account per installation, shared only the devices it needs, has the same effect. |

### Parmeter: P2P connection type

  | Choosable value | Description |
  | - | - |
  | Only local connection | It will only try to establish the P2P connection with the local address of the respective Eufy device. |
  | Quickest connection | It tries to establish the fastest possible P2P connection with the respective Eufy device, regardless of whether it is local or via the Eufy Cloud. |

### Device lists

  "Battery devices that stay connected", "Excluded devices", "Devices with a compatibility stream" and "Devices that record a clip on every detection" store serial numbers. While the instance runs, the devices are ticked in a list that shows name, model and serial number of every device the setting applies to. The instance fills that list once it has the device list from the Eufy Cloud; before that, for example while a captcha or verification code is pending, the list shows only the saved entries.

  A saved serial number without a device in the list stays in it, so it can be removed: marked "(excluded)" for an excluded device, which the instance never sees, and "(not connected)" for any other, such as a device that is no longer in the account.

  While the instance is stopped, the serial numbers are typed in instead: type one and press Enter. The serial number of a device is part of the object ID of each of its states: `eusec.<instance>.<station serial>.<device list>.<device serial>`.

## Livestream settings

  ![Livestream configuration page](_media/en/config02.png)

### General settings

  | Configuration parameter | Description |
  | - | - |
  | Hostname streaming url | Host name or address used in the livestream URLs. If empty, the URLs use the IPv4 address of the ioBroker host the instance runs on in the LAN, or its name if it has no such address. |
  | Max camera livestream duration | Maximum duration of a livestream in seconds, counted from its first picture. 0 seconds equal unlimited |
  | Wait for camera data (sec) | How long a livestream waits for data from the camera before it is given up (5 to 60 seconds, default 15). Battery cameras that first have to wake up often need more than 5 seconds. |
  | Livestream quality | Sets the streaming quality of every camera to low, medium or high before its livestream starts. At "Auto" the camera changes the resolution while the livestream runs, which browsers cannot follow (green or frozen picture). The setting changes the camera itself, like the eufy app does. On devices that name their qualities by resolution, low, medium and high are the lowest, second and third resolution, e.g. 720P, 1080P and 3K on the SoloCam S340; a fourth one such as "Ultra 4K" is never chosen. Default: as set on the camera. |
  | Start livestreams on demand | The livestream of a camera starts as soon as its player page or RTSP URL is opened and stops shortly after the last viewer left, so `start_stream` is not needed. The states `livestream` and `livestream_rtsp` always carry the URL. A station carries one livestream at a time: while one of its cameras is watched, the player of another one waits until the station is free. A livestream that nobody watches, also one started through `start_stream`, gives the station up as soon as another camera of it starts. A talkback keeps the station busy like a watched livestream. A camera that is watched around the clock streams around the clock, which drains the battery of a battery camera. The player page and API port of go2rtc have no authentication, so every device in the network that reaches them can wake the cameras. Off by default. |

### go2rtc settings

  | Configuration parameter | Description |
  | - | - |
  | API port | go2rtc API port setting |
  | SRTP port | go2rtc SRTP port setting |
  | WebRTC port | go2rtc WebRTC port setting |
  | RTSP port | go2rtc RTSP port setting |
  | RTSP username | go2rtc RTSP username setting |
  | RTSP password | go2rtc RTSP password setting. It protects the RTSP port only: the go2rtc API and player serve the same video without a login. go2rtc gets it on its command line, so other users of the ioBroker host can read it in the process list; use a password of its own |
  | Serve the player over https | For a visualisation opened over https: browsers block a player on plain http inside such a page. go2rtc then also serves the player over https on a port of its own, and the states `livestream` and the tab "Streams" use that URL. Plain http on the API port stays available. The certificates come from the ioBroker system settings (Certificates); Let's Encrypt collections are not offered. The host name in the URLs must match the certificate. A self-signed certificate has to be accepted once on every device by opening a player URL in its browser, otherwise the embedded player stays empty; the log then names that device once as a warning. When the certificates cannot be used, the player stays on plain http and the log says why. js-controller 7.2.3 or newer restarts the instance when a chosen certificate changes. https only encrypts the connection: the go2rtc API and player have no login, so never make their ports reachable from the internet, for example through port forwarding on the router. |
  | HTTPS port | Port of the https player, default 1985. Must differ from the other go2rtc ports. |
  | Public certificate, private key, chained certificate | The certificates for the https player. The chained certificate is optional. |
  | Devices with a compatibility stream | Cameras whose livestream is re-encoded to 720p H.264 before it reaches the player, for old WebViews, kiosk tablets and hardware decoders that cannot handle the resolution the camera sends. The states `livestream` and `livestream_rtsp` of such a camera point at the transcoded stream `<serial>_compat`, the untouched stream stays available under `<serial>`. Transcoding costs CPU on the ioBroker host while the stream is watched. go2rtc gives up a compatibility stream that delivers nothing for 30 seconds, so a camera that needs more than about 20 seconds to start its livestream fails the first attempt; opening the stream again within ten seconds then works, because the livestream is still running. Without access to GitHub the adapter falls back to go2rtc 1.9.4, which gives up on a camera after 5 seconds already. Picked from a list, see "Device lists" under "General settings". |

## Event clips

After a detection, the adapter records a few seconds of the camera's livestream as an MP4 file and
writes its path into the state `clip_path` of the device. A script can then send the clip, for
example with the telegram adapter. Clips from the livestream need go2rtc; the HomeBase 3 recordings
described below need only ffmpeg, which comes with the adapter.

- **Devices that record a clip on every detection:** the cameras that record
  automatically on every detection (motion, person, pet, sound, ringing and more), picked from a list,
  see "Device lists" under "General settings". Which detections a camera reports is set in the eufy app.
- **Clip length:** 5 to 60 seconds, default 15.
- **Clips kept per device:** 1 to 100, default 10. Older clips are deleted.

Writing the state `record_clip` of a camera starts a clip at once, whether the camera is listed or
not. The clips are stored in `iobroker-data/eusec.<instance>/clips/<serial>/`.

The clip starts when the livestream is up, about 1 to 3 seconds after the detection, so the moment
of the detection itself is not in it. A clip keeps the video format the camera sends, so a camera
that streams H.265 gives H.265 clips, and not every phone or player can show those. A camera with a
compatibility stream records that stream (720p H.264), which plays everywhere. If the maximum livestream duration leaves too little time for the clip, the clip is
shortened so that it ends about 3 seconds before the livestream does.

Cameras on a HomeBase 3 (T8030) get the HomeBase's own recording instead of a livestream clip. It is
complete from the start of the event and arrives about 30 seconds to 3 minutes after it: the adapter waits
for the camera's clip length plus 15 seconds (90 seconds if the camera does not report one), then
downloads the recording and writes its path into `clip_path`, like a clip. "Clip length" does not
apply to these cameras, "Clips kept per device" does. A camera on a HomeBase 3 that has no livestream
in the adapter, such as a model the adapter does not know, is offered in the list as well and gets
`clip_path`, but no `record_clip`. Writing `record_clip` still records a clip
from the livestream, because the HomeBase has no recording for a manual request. If the HomeBase has
no recording of the event, for example because it does not record in its current mode, the log
says so at info level and `clip_path` stays as it is.

Without "Start livestreams on demand", a livestream clip of a camera that is not streaming starts its
livestream and stops it again afterwards, unless somebody else watches it by then. On a battery
camera every clip therefore costs battery. A station carries one livestream at a time: while it
streams another of its cameras, the clip is skipped and the log says so (info level).

`clip_path` changes only when a clip is complete. Example script for the telegram adapter:

```js
// The clip folder of the instance; adjust it to your installation and instance number.
const CLIPS = '/opt/iobroker/iobroker-data/eusec.0/clips/';

on({ id: 'eusec.0.T8XXXXXXXXXXXXXX.cameras.T8YYYYYYYYYYYYYY.clip_path', change: 'ne', ack: true }, obj => {
    const file = obj.state.val;
    // Send only a clip of the adapter, never another file somebody wrote into the state
    if (typeof file === 'string' && file.startsWith(CLIPS) && !file.includes('..')) {
        sendTo('telegram.0', 'send', { text: file, caption: 'Motion at the front door' });
    }
});
```

The ID is `eusec.<instance>.<station serial>.cameras.<camera serial>.clip_path`; copy it from the
objects view. The script reacts only to values the adapter wrote (`ack: true`) and sends only files
in the clip folder: telegram sends whatever file path it gets, and `clip_path` is a state like any
other, so a user or script with write access to it could otherwise send any file of the ioBroker
host. On Windows the folder is written as `'C:\\ioBroker\\iobroker-data\\eusec.0\\clips\\'` in the script.

## Device Manager

The tab "Devices", and the Device Manager in the admin sidebar, show one card per eufy station and
device of the instance. A HomeBase has its own card, its devices are grouped below it; a device
that is its own station (battery doorbell, SoloCam, floodlight, indoor camera) has one card.

A card shows the connection to the station, battery and Wi-Fi signal where the device reports them,
and the last event picture. Depending on the device it offers:

- **Open player**: the livestream player of go2rtc in a new browser tab. It needs go2rtc; without it the
  action is missing.
- **Start livestream** / **Stop livestream**: only when livestreams are not started on demand; on
  demand the player starts the livestream itself.
- **Guard mode**: the mode of the station.
- **Restart station**, with a confirmation.

The details (⋮) show serial number, model, hardware and software version, the HomeBase of the
device, and the player and RTSP URLs.

A card action writes the same state as a click in the objects view (e.g. `start_stream`); whether
it worked shows in the states. The details show "—" for anything the device has not reported (yet).

Actions answer that the adapter is not connected to the eufy cloud yet while the adapter waits for
a captcha or verification code, and also after every start until the first device list is loaded
from the cloud. Try again a moment later. The cards need a running instance and admin 7.8.21 or later.

## Streams

  The tab "Streams" lists every device with a livestream: name, model, serial number and station, the player URL to open and the RTSP URL. A device with a compatibility stream also gets a link to the untouched stream. Below the table the tab says whether opening a URL starts the livestream and which address the URLs use when no host name is configured.
