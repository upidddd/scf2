<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/scf2-dark.svg">
  <img alt="scf2" src="assets/scf2-light.svg" width="300">
</picture>

```text
scf2 gives your screen share sound in Vesktop on Linux: what you hear in
your headphones, without Discord's own sound. A Vencord plugin, for
PipeWire and PulseAudio.


why it is needed

    The official Discord app for Linux sends no sound with a screen
    share at all.

    Discord in a browser and Vesktop run on Chromium, and on Linux
    Chromium can't capture the system's sound: it can share the sound
    of a browser tab, nothing else.

    Vesktop fills the gap with venmic, but every stream starts with the
    sound set to None, so viewers hear nothing unless you change it each
    time. And sharing "everything" also sends Discord's own sound:
    viewers hear their own voices back.

scf2 adds the sound by itself when a stream starts, the way you set it
up once: everything you hear except Discord, or only the apps you list.


install

    git clone https://github.com/upidddd/scf2.git
    cd scf2
    ./install.sh

Needs Vesktop, git and Node.js 20 or newer. The script clones Vencord
into ~/Vencord (VENCORD_DIR=/elsewhere for another folder), copies the
plugin and builds. Then, once:

    1  Vesktop: Settings > Vesktop Settings > Developer Options >
       Open Developer Settings
    2  Vencord Location > Change > ~/Vencord/dist
    3  restart Vesktop, Settings > Vencord > Plugins > scf2 > on

Already building Vencord yourself: copy scf2/ into src/userplugins/ and
run pnpm build. Coming from ScreenshareAudio: the settings carry over.

To update scf2: git pull in this folder, ./install.sh again, restart
Vesktop.


use

    1  in scf2's settings, pick what viewers hear (the defaults fit
       most people), play some music and press Test: what moves the
       meter is what viewers hear
    2  share your screen as usual; the share window has a "Stream
       sound" line from scf2 above Vesktop's own audio list


settings

    what viewers hear      everything except Discord, only the listed
                           apps, or off (Vesktop's list decides)
    listen to              your current output device, or all of them
    leave out Discord      the call's voices and sounds
    leave out these apps   spotify, telegram
    share only these apps  firefox, mpv
    stream volume          0 - 200 %, only for viewers
    leave out microphones  input devices and apps that record
    sound system           automatic, PipeWire (venmic), PulseAudio
    message on start       a toast when the stream sound is on


how it works

    PipeWire      venmic, built into Vesktop: links the apps to a
                  capture device, no delay, follows new apps
    PulseAudio    pactl: a capture sink and a mix sink; the shared
                  apps play through the mix, so you still hear them;
                  all undone when the stream ends, leftovers of a
                  crash cleaned up on the next start

While a stream runs scf2 keeps the capture on the capture device, so
your microphone can't slip into the stream, and keeps Discord's own
microphone off the capture device, so your call never carries the
computer's sound.


when something is wrong

    scf2 is not in the list     Vencord Location must be the dist folder
                                install.sh printed, ~/Vencord/dist by
                                default (step 2 above); restart Vesktop
    the meter does not move     is something playing on the output
                                shown in the settings?
    viewers hear themselves     turn on "leave out Discord"
    the call goes silent        turn off "Microphone Workaround" in
                                Vesktop's own settings
    pactl is not installed      pulseaudio-utils (Debian, Fedora),
                                libpulse (Arch)
    nothing at all on PipeWire  set the sound system to PulseAudio


licence

    GPL-3.0, like Vencord.
```
