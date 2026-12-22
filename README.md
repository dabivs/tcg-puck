# TCG Puck

Companion web app for the TCG life-counter pucks (Waveshare knob 1.8", round 1.85", Hosyond 2.8").

**Open it:** https://dabivs.github.io/tcg-puck/ in Chrome or Edge on a computer, then click *Install* in the address bar to keep it as an app.

With a puck plugged in over USB you can:
- update its firmware (no VS Code needed),
- edit the game list, starting life and steps,
- change settings and player names,
- upload background pictures for Star Wars Unlimited aspects and other games.

Pucks need firmware 1.4.0 or newer to talk to the app. A puck on older firmware can be updated from the **Update** tab → *Install on any puck*.

`firmware/` holds the stable release for each board and `firmware/beta/` the beta; each has a `manifest.json` with the version and files. Pick the channel on the app's Update tab.

See [LICENSE](LICENSE): free for noncommercial use; commercial use needs written permission.
