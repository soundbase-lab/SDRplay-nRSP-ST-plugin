# The SDRconnect WebSocket API, as this plugin uses it

Sources: *SDRconnect WebSocket API 1.0.4* and *nRSP-ST WebSocket API –
Supplementary Information*, both linked from <https://sdrplay.com/websocket-api/>,
and SDRplay's JavaScript and C# examples from the same page.

## Transport

| | |
|---|---|
| URL | `wss://<host>:5454/` on an nRSP-ST (firmware 1.0.23+); `ws://…:5454/` from SDRconnect desktop/headless |
| Enabled by | nRSP Administrator → Streaming → **Enable WebSocket API (port 5454)**. Off by default. |
| TLS | Mandatory on the nRSP-ST. Self-signed unless the owner installed a PFX, so the plugin does not verify it against a CA; the device's **Certificate fingerprint** setting pins it. |
| Login | Mandatory on the nRSP-ST, whatever "Require authentication" says. Users and their control rights are the ones set up in nRSP Administrator → Users. |
| Discovery | mDNS `_sdrplay-nrsp-connect._tcp`; instance and host `nrsp<serial>` (e.g. `nrsp240516f750.local`), SRV port 50000 (SDRconnect's native protocol, *not* this API), TXT `VERSION=1 LABEL=nRSP`. Observed on a real unit, not in the spec. |

## Text messages

One JSON object per WebSocket message, every field a string:

```json
{ "event_type": "set_property", "property": "device_center_frequency", "device": "primary", "value": "101000000" }
```

`device` is optional and defaults to `primary`; the nRSP-ST has one tuner, so
the plugin omits it.

| From the client | Used for |
|---|---|
| `auth` (property = username, value = password) | answering `auth_request` |
| `get_property` | reading anything; answered by `get_property_response` |
| `set_property` | tuning, sample rate, LNA, antenna, spectrum window. **No acknowledgement**: the plugin reads every value back with `get_property` and uses what comes back. |
| `spectrum_enable` `"true"/"false"` | subscribing this connection to spectrum frames |
| `device_stream_enable` `"true"/"false"` | starting the radio if `started` is false; stopped again on close only if the plugin started it |
| `selected_device_name` | only if `active_device` is empty (SDRconnect with nothing selected) |

| From the unit | |
|---|---|
| `auth_request` / `auth_status` | the login handshake (TLS only) |
| `get_property_response` | the answer to `get_property` |
| `property_changed` | pushed whenever a property changes, by anyone |

Properties the plugin reads: `api_version`, `active_device`, `valid_devices`,
`can_control`, `started`, `overload`, `device_center_frequency`,
`device_sample_rate`, `lna_state`, `lna_state_min`, `lna_state_max`,
`valid_antennas`, `active_antenna`, `spectrum_ref_level`, `spectrum_base`.

## Binary messages

Two-byte little-endian payload type, then the payload. Type **3** is the
primary tuner's spectrum: unsigned 8-bit FFT bins "normalised to visible
range". The plugin ignores 1, 2 (audio, IQ) and 4–6 (secondary tuner).

## Observed on hardware

Measured on an nRSP-ST running API 1.0.4, December 2026. Each of these either
fills a gap in the spec or contradicts what it would lead you to expect, and
`driver/fake-nrsp.js` mimics all of them.

| | What the unit does | What the plugin does about it |
|---|---|---|
| Login | `auth_request` on every connection, even with "Require authentication" off. Success is `auth_status` `"true"`. | Refusals are matched by `AUTH_REFUSED`; `"true"` is success. |
| Hardware control | `can_control` is `false` at login and pushed `true` about **1 s later**. Until then every `set_property` is silently ignored. | `open()` waits up to 3 s for it; no warning is raised meanwhile. |
| Numbers | Floats come as `"2000000.000000"`, `"26.000000"`. `active_device` is `"0"`, not a name. | Parsed with `Number()`. |
| Unknown properties | No reply at all (`iq_available`, `rf_notch_enable`, `dab_notch_enable`). | The plugin never asks for them; `getProperty` times out rather than hangs. |
| Out-of-range sets | **Ignored, not clamped**: the old value stays. | Every set is read back, and the echo reports what stayed. |
| Spectrum window | `spectrum_base` ≥ −160, `spectrum_ref_level` ≤ 0. Default −145 / −20. | Set to −160 / 0. 0.63 dB a step. |
| Noise floor | About −151 at 2 MS/s and −142 to −148 at 8–10 MS/s, LNA state 0, on the window's scale. The default −145 floor of the window clips it. | That is why the window is set wider. |
| Spectrum frames | **512 bins at every sample rate**; ~10–17 frames/s. DC-centred, lowest frequency first, spanning exactly the sample rate. Confirmed by tuning ±1 MHz around a 96.0 MHz FM carrier: it moved 64 bins each way at 8 MS/s. | `binFrequency` and RBW = sample rate / 512. |
| Passband edges | The outer 32 bins at each end are always 0; at 2 MS/s the next 32–64 roll off a few dB. | `USABLE_FRACTION` 0.75. A stitched 470–616 MHz sweep showed no scalloping (capture edges vs middles: median 0.0 dB). |
| Sample rates | 2, 6, 8, 10 MS/s accepted; **4 MS/s silently refused**. | Offered as RBW choices 3906 / 11719 / 15625 / 19531 Hz. Auto is 10 MS/s. |
| Retune timing | Read-back is correct ~6 ms after the set; the spectrum follows **0–4 frames later** (usually 1–2). | Retune settle defaults to 3 frames. A 470–616 MHz sweep at 10 MS/s takes ~4.7 s. |
| LNA range | `lna_state_max` depends on the band and is pushed on a retune that changes band: 18 (10 MHz), 24 (50), 26 (100), 27 (250), **20 (420–700 MHz)**, 18 (≥ 1 GHz). | The adapter follows the pushes when clamping. One LNA number is a different gain in each band, so a sweep crossing a band edge is not level-consistent. |
| `lna_state` | Applies, but **always reads and pushes `0`**. Higher is **more** gain: 0 → 20 raised a carrier 45 dB and the floor 48 dB. | The plugin remembers what it set, and sets it explicitly on the first configuration. |
| Level scale | Not gain-compensated: it moves with `lna_state`. A local FM broadcast carrier read −118.6 at LNA 0. | An *uncalibrated* note stays up until **Level offset** is set, which holds for one LNA state. |
| TLS certificate | Self-signed `CN=nrsp.local`, issued 2022, valid until 2049: apparently a factory certificate, possibly the same on every unit. | Pinning its fingerprint proves the peer is an nRSP-ST with the factory certificate, not that it is a particular one. For that, install your own certificate in nRSP Administrator → Certificate and pin that. |

Still unverified: whether the spectrum window is per connection or shared
with other clients of the same unit, and what happens to a sweep when
another client takes control mid-sweep (the plugin pauses on the
`can_control` push and discards the sweep in progress).
