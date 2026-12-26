![Logo](admin/enet.png)
# ioBroker.enet

![Number of Installations](http://iobroker.live/badges/enet-installed.svg) ![Number of Installations](http://iobroker.live/badges/enet-stable.svg) [![NPM version](http://img.shields.io/npm/v/iobroker.enet.svg)](https://www.npmjs.com/package/iobroker.enet)
[![Downloads](https://img.shields.io/npm/dm/iobroker.enet.svg)](https://www.npmjs.com/package/iobroker.enet)

[![NPM](https://nodei.co/npm/iobroker.enet.png?downloads=true)](https://nodei.co/npm/iobroker.enet/)

**Tests:** Linux/Mac: [![Travis-CI](https://travis-ci.org/SebastianSchultz/ioBroker.enet.svg?branch=master)](https://travis-ci.org/SebastianSchultz/ioBroker.enet)
Windows: [![AppVeyor](https://ci.appveyor.com/api/projects/status/9ow8uf5dq6u8fpfv/branch/master?svg=true)](https://ci.appveyor.com/project/SebastianSchultz/iobroker-enet/branch/master)

Jung/Gira eNet Smarthome Adapter for [ioBroker smart home system](https://www.iobroker.net)

Control Jung/Gira eNet smarthome devices using the Jung/Gira eNet Mobile Gate Wireless IP gateway (https://www.gira.com/en_GB/gebaeudetechnik/systeme/enet/enet-produkte/bediengeraete/enet-mobile-gate.html) or the Jung/Gira eNet Smart Home Server.

## Finding a Mobile Gate

With a running instance in Gateway mode, choose **Find Mobile Gates** in the instance settings. This starts one three-second IPv4 search on the local network. The instance can start with an empty IP field. **Find Mobile Gates** lists addresses without editing the form. When the field is empty, **Find and fill IP** can insert a single result into the form. With multiple results, enter the desired address manually. Review the IP and save to apply it. Discovery never saves the settings or sends device commands. The log shows when discovery starts and how many gateways were found. Debug logging includes the sender address and response lengths. You can still enter a hostname or IP address directly if broadcasts are unavailable, for example on a routed or isolated Docker network. The search uses UDP port 2906 locally and sends two broadcasts to port 3112.

Mobile Gate connections use TCP port 9050. The settings show this fixed port even when the IP field is empty. The editable port is reserved for the eNet Smart Home Server and retains its value when switching modes.

The existing gateway version request populates three read-only text states, `info.gatewayFirmware`, `info.gatewayHardware` and `info.gatewayProtocol`. An empty value indicates a missing version field. These states describe the last version request. Check `info.connection` for connectivity.

## Mobile Gate feedback

**Polling** is the default for new and existing instances. The adapter requests feedback at the configured interval and skips a cycle if the previous request is still open.

**Push** keeps one subscription open for channel updates. The adapter retries project discovery and reconnects after a disconnect with increasing delays. Push runs without a polling timer. To switch back, select **Polling** and save. In push mode, `info.connection` indicates that the gateway has accepted a subscription. Individual channels can still be waiting for feedback.

When testing alongside Homebridge, start with **Read only** enabled and **Acknowledge updates (experimental)** disabled. Read only prevents the adapter from forwarding switch, dimmer and blind commands. If a client tries to write a value, the adapter restores the latest valid reading received since startup. This local correction leaves the feedback quality and timestamps unchanged. Before the first valid reading, the request stays unacknowledged. Read only does not change ioBroker permissions. The optional receipt acknowledges an incoming push message to the gateway. Both options are off by default. These settings have no effect on the eNet Smart Home Server.

The existing `channelN.STATE` and `channelN.LEVEL` IDs are preserved. Each monitored channel also has three read-only data points.

| Data point | Meaning |
| --- | --- |
| `quality` | `confirmed` for valid feedback, `unknown` for an invalid or unavailable value, `stale` while waiting for fresh feedback after setup, a disconnect or a missing poll result |
| `lastUpdate` | Local receipt time of the latest report, including an unknown value |
| `lastConfirmed` | Local receipt time of the last valid report |

Times are Unix milliseconds. Unknown or missing feedback preserves the last valid value and confirmation time. A quiet push channel can stay confirmed indefinitely. Check the timestamps if your automation requires recent feedback.

Three read-only diagnostics are reset each time the instance starts in Gateway mode. They use existing traffic.

| Data point | Meaning |
| --- | --- |
| `info.gatewayPushChannels` | JSON array of channel numbers accepted for the current push subscription. Empty while offline or polling. Compare with `eNet.subscribeable_channels` to identify channels that were requested but not accepted. |
| `info.gatewayPushReconnects` | Successful push subscriptions after the first one since startup. Failed attempts and polling cycles do not count. |
| `info.gatewayLastFeedback` | Local time of the last valid actuator report across all channels in Unix milliseconds, or zero before the first report. Command replies, invalid reports and local corrections do not advance it. |

### Sending Mobile Gate commands

With **Read only** disabled, write a boolean to a switch's `STATE` or a number from 0 to 100 to a dimmer's or blind's `LEVEL`. The adapter uses the actuator type from the gateway project and ignores writes to unknown actuators. Push sends commands over the subscribed connection for accepted channels. Polling uses a separate command connection and releases it after 500 ms of inactivity.

Only one command at a time waits for a gateway reply. If more requests arrive for the same channel, the latest waiting target replaces earlier waiting targets. Dimmer targets for the same channel are spaced at least 150 ms apart. This is intended for absolute values, not pulse sequences.

The debug log shows the channel, response value and round-trip time for each command reply. A reply can contain the previous value. Only a separate device report updates the feedback timestamps.

If no valid report arrives within seven seconds, the adapter marks the channel as `stale` and restores the last confirmed value received since startup. Polling allows at least one configured interval plus three seconds. Without a cached reading, a normal request remains unacknowledged. Check `quality` and `lastConfirmed` as well as `ack` before using a value as live feedback.

**Push-button channels** accepts a comma-separated list of binary channel numbers, for example `19, 21`. This list is optional. Every binary channel follows an OFF report even if the list is empty. A timed switch and a button can produce the same short ON/OFF sequence, so the adapter only applies the following safeguards to listed channels. On a configured button, write `true` once to press it. A write of `false` only resets the local control. Further presses are ignored while waiting for release. An OFF report releases the button immediately. If no release arrives, the control returns to `false` locally seven seconds after the request or the latest ON report. The fallback sets `quality` to `stale` without changing the feedback timestamps or sending an OFF command. The button state describes the contact. A connected relay can keep the lamp on after release.

After a disconnect or a three-second command timeout the adapter discards pending commands. It does not replay them on reconnect. Queued targets expire after three seconds. A timeout does not establish whether the actuator executed the command. Check the actual state before repeating an action.

## Testing

Run `npm ci` and `npm test` for the unit and package checks. Run `npm run test:integration` separately to start an isolated ioBroker test controller. The testing tools can download controller dependencies during setup.

The integration tests use a simulated Mobile Gate and an HTTP Smart Home Server on loopback with synthetic data. They cover polling, push, reconnects, write protection, commands, button release, existing state names and values, and server session handling. The discovery test reserves UDP 2906 to exercise the error path without sending a broadcast. Run one suite at a time with TCP 9050, UDP 2906 and the controller test ports available.

## Changelog

<!--
  Placeholder for the next version (at the beginning of the line):
  ### **WORK IN PROGRESS**
-->
### **WORK IN PROGRESS**
* (tglynx) Add integration tests for Mobile Gate feedback, upgrades and Smart Home Server sessions.
* (tglynx) Show active push channels, successful reconnections and the last valid Mobile Gate report.
* (tglynx) Find Mobile Gates on demand and expose firmware, hardware and protocol information.
* (tglynx) Add optional push-button channels and recover from missing Mobile Gate feedback.
* (tglynx) Reuse Mobile Gate connections for commands, combine rapid dimmer requests and handle missing replies.
* (tglynx) Add optional Mobile Gate push updates, read-only mode and per-channel feedback diagnostics.
* (tglynx) Add a Mobile Gate subscription client and loopback tests.
* (tglynx) Avoid duplicate gateway polling, preserve valid readings and handle server logout safely.
* (tglynx) Update test tooling and add offline tests for Mobile Gate and Smart Home Server on Node.js 22, 24 and 26.

### 2.0.10 (2025-06-29)
* fixed issue#89

### 2.0.9 (2025-06-29)

#### Server version
* added clearTimeout in main.js
* added username as encryptedNative,-> please input username once again
* added script package.json

#### Gateway version
* fixed warnings from Issue#86, -> please remove object tree before first start

### 2.0.8 (2025-06-25)
* fixed problem causing UnAuthorized LOGIN
* changed some Async functions

### 2.0.7 (2025-06-25)
* fixed problem causing UnAuthorized LOGIN
* changed some log output

### 2.0.6 (2025-06-18)
* fixed problem causing UnAuthorized LOGIN

### 2.0.5 (2025-06-12)
* fixed warning: "Object of state 'enet.....value' is missing the required property "common.type"\
  fixed warning: "State value to set for 'enet....value' has to be type "string" but received type "boolean"\
  **to fix above: delete Project- and Scenes-Object tree**
* adopted some log output

  **Breaking Change**
  be aware, if you update direct to new version\
  username/password are stored encrypted, **you need to input username/password <ins>once</ins> again**

### 2.0.4 (2025-06-07)
*  fixed error in Gateway "statechange" function

### 2.0.3 (2025-06-05)
* switched configUI to JSON

   #### Gateway version
* "discover.js" and "gateway.js" replaced by files from Version 1.2.2\
   and reformatted accroding to requirements from ESLINT\
   **no logical code changed**\
   Gateway function activated again,\
   eNet Gateway version should now be running again (depending on outstanding tests)

  #### Server version

  **Breaking Change**
* username/password are stored encrypted, **you need to input username/password <ins>once</ins> again**
* fixed wrong type-errors/warnings,   **you should delete project and scenes folder**\
  (will be rebuild during Adapter start)

### 2.0.2 (2025-05-30)
* (stoffel7) fixed error in io-package.json (materialize)
* index.html removed
* fixed JSDoc issues
  
* Gateway version actually not supported, please remain on Version 1.0.1

### 2.0.1 (2025-05-26)
* (stoffel7) adpter takeover and added some changes to requests from adapter creator
* added PING function, ( config-> interval=0 no PING)

### 1.2.2 (2023-09-28)

-   minor changes/fixes for js-controller 5

### 1.2.0 (2023-09-19)
* (stoffel7) fixed some bugs, check for js-contoller 5.0 ( uploaded source)

### 1.1.0 (2022-11-29)
* (stoffel7) fixed some minor bugs ( uploaded orignal source)

### 1.0.52 (2021-03-23)
* (stoffel7) fixed some errors ( deltree.fct, valueChanged..)

### 1.0.2 (2021-03-19)
* (stoffel7) reprogrammed eNet-Server

### 1.0.1 (2019-01-21)
* (SebastianSchultz) added support for compact mode

### 1.0.0 (2019-01-21)
* (SebastianSchultz) first release

## License

The MIT License (MIT)

Copyright (c) 2025 stoffel7

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
