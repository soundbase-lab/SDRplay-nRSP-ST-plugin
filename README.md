# SDRplay nRSP-ST for SoundBase

A SoundBase plugin that makes an [SDRplay nRSP-ST](https://www.sdrplay.com/)
networked receiver a live-scan spectrum analyzer, over the SDRconnect
WebSocket API built into the unit.

## Setting up the unit

1. Firmware **1.0.23 or later**.
2. nRSP Administrator → **Streaming** → turn on **Enable WebSocket API (port 5454)**.
3. nRSP Administrator → **Users**: a login for SoundBase. The API always
   requires one, and the user needs hardware control to tune the unit.

## In SoundBase

Units on the same subnet are found over mDNS and listed as
`nRSP-ST nrsp<serial>`. A unit whose WebSocket API is still off is listed with
**(WebSocket API off)** after its name. Put the login in the plugin's
**Default username / password** settings or in the device's own settings.
Units on another subnet go in **Other unit addresses**, or can be added by
hand.

### How it sweeps

The nRSP-ST sees up to 10 MHz at once. A span that fits is served live, one
frame per sweep. A wider span, such as a 470–616 MHz UHF coordination, is a
stepped sweep: retune, settle, capture, and stitch the captures onto
SoundBase's point grid. At 10 MS/s a 470–616 MHz sweep is 20 steps and takes about 5 s on the unit. Each point takes the **peak** of the bins it covers,
so a narrow carrier stays visible when zoomed out. RBW is the FFT bin width:
choosing one chooses the sample rate.

| Control | |
|---|---|
| LNA state | RF gain: higher is more. Levels move with it, so set Level offset again after changing it. Lower it when the **overload** warning appears. |
| Antenna input | From the unit's own list. |
| Level offset | The unit reports its display scale, not calibrated dBm. Set this against a known signal, at the LNA state you will use. |
| Retune settle | Frames discarded after each retune. Raise it if a wide sweep shows doubled or missing carriers at regular intervals. |

## Development

```sh
npm install
npm test                  # wire client, sweep geometry, whole stack under the shell
npm run doctor            # is the plugin well-formed
npm run smoke             # boots as SoundBase does and handshakes
npm run fake              # a fake unit on wss://127.0.0.1:5454 (admin / secret)
NRSP_PASSWORD=… npm run live-check -- <host> --user <name> [--spectrum]
```

`live-check` is read-only unless given `--start`. It is the first thing to run
against real hardware: [`driver/protocol.md`](driver/protocol.md) lists what
the published API leaves unspecified, and what this plugin assumes until a
unit confirms it.

```
adapter.js                   the SoundBase contract: discovery, open, applyConfig, sweeps
driver/sdrconnect-client.js  the wire: TLS, login, properties, spectrum frames
driver/stepped-sweep.js      captures -> start/stop/pointCount traces
driver/discovery.js          mDNS and port checks
driver/fake-nrsp.js          a unit to test against
```
