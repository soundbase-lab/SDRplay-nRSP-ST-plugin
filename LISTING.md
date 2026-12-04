**Turn an SDRplay nRSP-ST into a live-scan spectrum analyzer in SoundBase.**

The plugin connects to the nRSP-ST over its built-in WebSocket API. It needs no SDRconnect, no drivers and no USB. Spans up to 7.5 MHz update live. Wider spans, such as a full 470–616 MHz UHF coordination, are swept in steps and stitched into one trace, which takes about 5 seconds per sweep.

**Before you start**

- An SDRplay nRSP-ST on firmware **1.0.23 or later** (update it with nRSPUpdater).
- The nRSP-ST and the SoundBase computer on the same network. For a different subnet, see *Adding a unit by address* below.

**1. Set up the nRSP-ST** (once, in nRSP Administrator)

1. **Streaming:** turn on **Enable WebSocket API (port 5454)** and save.
2. **Users:** create a user for SoundBase, for example `soundbase`, with a strong password. The WebSocket API always requires a login, even with "Require authentication" turned off.
3. Optional: **Certificate.** The unit ships with a self-signed certificate that may be the same on every unit. If you need SoundBase to prove which unit it is talking to, install your own certificate.

**2. Set up the plugin** (in SoundBase's plugin manager)

1. Install **SDRplay nRSP-ST** from the Lab.
2. In the plugin's settings, enter the username and password from step 1 under **Default username** and **Default password**.

**3. Use it**

1. In Coord, open **Live Scan Data Settings** from the plot's control bar.
2. Your unit appears in **Select a device** as `nRSP-ST nrsp<serial>`. It is found automatically and keeps its identity if its IP address changes.
3. Choose it, set your start and stop frequencies, save, and press **Live**.

**Adding a unit by address**

Automatic discovery only works on the computer's own subnet. For a unit elsewhere, add its IP address or hostname to the plugin's **Other unit addresses** setting, or add a device by hand with its address. A unit can also have its own username and password in its device settings, which override the defaults.

**Controls**

- **RBW:** 3.9, 11.7, 15.6 or 19.5 kHz. A narrower RBW gives finer detail but more steps, so slower sweeps. Leave it on auto (19.5 kHz) for the fastest wide sweeps.
- **LNA state:** RF gain. Higher means more gain. The range depends on the band (0–20 across UHF). Lower it if the **overload** warning appears near strong transmitters.
- **Antenna input:** A, B or C. Antenna C covers up to 200 MHz only.
- **Level offset:** see the note on levels below.
- **Retune settle:** frames discarded after each retune of a wide sweep. The default, 3, suits most setups. Raise it if carriers appear doubled or missing at regular intervals across the span.

**Good to know**

- **Levels are relative, not calibrated dBm.** The nRSP-ST reports its spectrum on its own display scale, and that scale moves with the LNA state. Comparing signals with each other and against the noise floor is sound. For absolute levels, measure a known signal and set **Level offset** so the trace agrees. Repeat this whenever you change the LNA state.
- **SoundBase needs hardware control of the unit.** If another SDRconnect user holds control, sweeps pause and SoundBase shows a warning until control is released.
- **Sweeping retunes the unit.** Anyone else listening to the same nRSP-ST will hear it jump around while a wide sweep runs.
- **Passwords are stored in your SoundBase project without encryption.** Give SoundBase its own nRSP-ST user rather than reusing your administrator password.

**Troubleshooting**

- **The unit is listed as "(WebSocket API off)":** turn on the WebSocket API (step 1.1). Check the firmware is 1.0.23 or later.
- **"refused the login":** the username or password doesn't match a user in nRSP Administrator > Users.
- **"requires a username and password":** fill in the plugin's default credentials or the device's own.
- **The unit isn't listed at all:** it is probably on another subnet, or your network blocks mDNS. Add it by IP address.
- **"could not be resolved":** this computer can't resolve `.local` names. Use the unit's IP address instead.
