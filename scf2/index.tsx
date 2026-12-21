/*
 * scf2: sound for screen sharing in Vesktop on Linux.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { definePluginSettings, migratePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { Heading } from "@components/Heading";
import { Paragraph } from "@components/Paragraph";
import { classNameFactory } from "@utils/css";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { createRoot, React, Select, showToast, useEffect, useRef, UserStore, useState } from "@webpack/common";

import type { AudioInfo } from "./native";

const Native = VencordNative.pluginHelpers.scf2 as PluginNative<typeof import("./native")>;
const logger = new Logger("scf2");
const cl = classNameFactory("vc-scf2-");

const DEVICE = "vencord-screen-share"; // the capture device Vesktop and this plugin both use
const DISCORD_APPS = ["discord", "discord canary", "discord ptb", "vesktop", "webcord", "legcord", "armcord", "equibop"];

type Engine = "pipewire" | "pulse";

const settings = definePluginSettings({
    status: {
        type: OptionType.COMPONENT,
        component: () => <Status />
    },
    source: {
        type: OptionType.SELECT,
        description: "What viewers hear",
        options: [
            { label: "Everything you hear, except Discord", value: "everything", default: true },
            { label: "Only the apps listed below", value: "apps" },
            { label: "Off: Vesktop's own audio list decides", value: "picker" }
        ]
    },
    output: {
        type: OptionType.SELECT,
        description: "Listen to",
        options: [
            { label: "Your current output device", value: "default", default: true },
            { label: "Every output device", value: "all" }
        ]
    },
    excludeDiscord: {
        type: OptionType.BOOLEAN,
        description: "Leave out Discord (the call's voices and sounds), or viewers hear themselves",
        default: true
    },
    excludeApps: {
        type: OptionType.STRING,
        description: "Leave out these apps, comma separated (spotify, telegram)",
        default: ""
    },
    includeApps: {
        type: OptionType.STRING,
        description: "Share only these apps, comma separated (firefox, mpv), for \"Only the apps listed below\"",
        default: ""
    },
    volume: {
        type: OptionType.SLIDER,
        description: "Stream volume, % (only what viewers hear)",
        markers: [0, 25, 50, 75, 100, 125, 150, 175, 200],
        default: 100,
        stickToMarkers: false
    },
    ignoreMics: {
        type: OptionType.BOOLEAN,
        description: "Leave out microphones and apps that record",
        default: true
    },
    engine: {
        type: OptionType.SELECT,
        description: "Sound system",
        options: [
            { label: "Automatic", value: "auto", default: true },
            { label: "PipeWire (venmic)", value: "pipewire" },
            { label: "PulseAudio (pactl, also works on PipeWire)", value: "pulse" }
        ]
    },
    notify: {
        type: OptionType.BOOLEAN,
        description: "Show a message when the stream sound starts",
        default: true
    }
});

/* ---------- picking the sound ---------- */

const names = (text: string) => text.split(",").map(x => x.trim().toLowerCase()).filter(Boolean);

function excludedNames() {
    const s = settings.store;
    return [...names(s.excludeApps), ...(s.excludeDiscord ? DISCORD_APPS : [])];
}

async function venmicList(): Promise<any[]> {
    try {
        const r = await VesktopNative.virtmic.list();
        return r?.ok ? r.targets : [];
    } catch {
        return [];
    }
}

// venmic matches exact property values, so the names typed in the settings are matched against the apps that play
// right now (case-insensitively, by name or binary), plus a few spellings for apps that start later
function nodeRules(list: string[], nodes: any[]) {
    const rules: Record<string, string>[] = [];
    const add = (k: string, v: string) => {
        if (v && !rules.some(r => r[k] === v)) rules.push({ [k]: v });
    };
    for (const n of list) {
        for (const node of nodes) {
            const app = String(node["application.name"] ?? "");
            const bin = String(node["application.process.binary"] ?? "");
            if (app.toLowerCase() === n || app.toLowerCase().includes(n)) add("application.name", app);
            if (bin.toLowerCase() === n || bin.toLowerCase().replace(/-bin$/, "") === n) add("application.process.binary", bin);
        }
        const cap = n.replace(/\b\w/g, c => c.toUpperCase());
        for (const v of new Set([n, cap])) {
            add("application.name", v);
            add("application.process.binary", v);
        }
    }
    return rules;
}

async function chooseEngine(): Promise<Engine | null> {
    const want = settings.store.engine;
    if (want === "pulse") return "pulse";
    let venmic = false;
    try {
        const r = await VesktopNative.virtmic.list();
        venmic = !!(r?.ok && r.hasPipewirePulse);
    } catch { }
    if (venmic) return "pipewire";
    if (want === "pipewire") return null;
    const info = await Native.getInfo();
    return info.ok ? "pulse" : null;
}

// venmic reads its options from Vesktop's settings when it links: scf2's are set for that moment and yours come back
// right after, with one change: Vesktop's "Microphone Workaround" stays off. With it on, venmic grabs the first
// recording stream of Chromium, which is Discord's microphone, and the call goes silent; scf2 keeps the capture on the
// capture device by itself instead (pinCapture). Nothing is written when the stream ends: changing Vesktop's audio
// settings mid-call makes it set the sound up again, and the call drops.
async function linkVenmic() {
    const s = settings.store;
    const full = await VesktopNative.settings.get();
    const before = full.audio;
    const audio = {
        ...(before ?? {}),
        onlySpeakers: true,
        onlyDefaultSpeakers: s.output === "default",
        ignoreDevices: true,
        ignoreInputMedia: s.ignoreMics,
        workaround: false
    };
    await VesktopNative.settings.set({ ...full, audio }, "audio");
    try {
        const nodes = await venmicList();
        if (s.source === "apps") {
            const include = nodeRules(names(s.includeApps), nodes);
            if (!include.length) throw new Error("List the apps to share first (Only the apps listed below)");
            await VesktopNative.virtmic.start(include);
        } else {
            await VesktopNative.virtmic.startSystem(nodeRules(excludedNames(), nodes));
        }
    } finally {
        const keep = before ? { ...before, workaround: false } : before;
        await VesktopNative.settings.set({ ...(await VesktopNative.settings.get()), audio: keep }, "audio");
    }
}

async function linkPulse() {
    const s = settings.store;
    if (s.source === "apps" && !names(s.includeApps).length) throw new Error("List the apps to share first (Only the apps listed below)");
    try {
        await VesktopNative.virtmic.stop();
    } catch { }
    await Native.startPulse(
        { output: s.output as "default" | "all", mode: s.source as "everything" | "apps", exclude: excludedNames(), include: names(s.includeApps), excludeSelf: s.excludeDiscord },
        ""
    );
}

async function findDevice() {
    for (let i = 0; i < 30; i++) {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const d = devices.find(x => x.kind === "audioinput" && x.label === DEVICE);
        if (d) return d.deviceId;
        await new Promise(r => setTimeout(r, 100));
    }
    throw new Error("The capture device did not appear");
}

interface Capture {
    engine: Engine;
    track: MediaStreamTrack;
    raw: MediaStream;
    ctx?: AudioContext;
}

// Sets up the routing and returns the track viewers will hear.
async function capture(): Promise<Capture> {
    const engine = await chooseEngine();
    if (!engine) throw new Error(settings.store.engine === "pipewire" ? "PipeWire (venmic) is not available here" : "No sound system found: is pactl installed?");
    if (engine === "pipewire") await linkVenmic();
    else await linkPulse();
    // a failure after the link must undo it: no caller has a capture to release
    try {
        return await open(engine);
    } catch (e) {
        await Native.releaseCapture().catch(() => { });
        await unlink(engine);
        throw e;
    }
}

async function open(engine: Engine): Promise<Capture> {
    const before = await Native.captureStreams().catch(() => [] as number[]);
    const raw = await navigator.mediaDevices.getUserMedia({
        audio: {
            deviceId: { exact: await findDevice() },
            autoGainControl: false,
            echoCancellation: false,
            noiseSuppression: false,
            channelCount: 2,
            sampleRate: 48000,
            sampleSize: 16
        }
    });
    // make sure the new recording stream reads the capture device, not the microphone
    const moved = await Native.pinCapture(before, engine === "pipewire" ? "vencord-screen-share" : "vencord_screen_share").catch(e => {
        logger.error("could not check the capture stream", e);
        return 0;
    });
    if (moved) logger.info(`moved ${moved} recording stream(s) from the microphone to the capture device`);
    // with Vesktop's "Initial Mute" on, venmic's microphone starts muted; Vesktop unmutes it only once a stream is
    // running, so the test (and a stream the plugin set up) would stay silent without this
    if (engine === "pipewire") {
        await new Promise(r => setTimeout(r, 150));
        await VesktopNative.virtmic.unmute().catch(() => { });
    }
    const vol = settings.store.volume / 100;
    if (Math.abs(vol - 1) < 0.01) return { engine, track: raw.getAudioTracks()[0], raw };
    // the volume: a gain node between the device and the stream
    const ctx = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
    await ctx.resume().catch(() => { });
    const gain = ctx.createGain();
    gain.gain.value = vol;
    const out = ctx.createMediaStreamDestination();
    out.channelCount = 2;
    ctx.createMediaStreamSource(raw).connect(gain).connect(out);
    return { engine, track: out.stream.getAudioTracks()[0], raw, ctx };
}

async function release(c: Capture | null, unlinkRoute = true) {
    if (!c) return;
    c.track.stop();
    c.raw.getTracks().forEach(t => t.stop());
    c.ctx?.close().catch(() => { });
    await Native.releaseCapture().catch(() => { });
    if (unlinkRoute) await unlink(c.engine);
}

const unlink = (engine: Engine) =>
    (engine === "pulse" ? Native.stopPulse() : VesktopNative.virtmic.stop()).catch(() => { });

/* ---------- the stream ---------- */

let live: Capture | null = null;
let testing = false;
let originalGetDisplayMedia: typeof navigator.mediaDevices.getDisplayMedia | null = null;

async function describe() {
    const s = settings.store;
    const what = s.source === "apps" ? names(s.includeApps).join(", ") : "everything you hear";
    let where = s.output === "all" ? "every output" : "your output";
    try {
        const info = await Native.getInfo();
        const sink = info.sinks.find(x => x.name === info.defaultSink);
        if (s.output === "default" && sink) where = sink.description;
    } catch { }
    return `Stream sound: ${what} on ${where}${s.excludeDiscord ? ", without Discord" : ""}`;
}

async function attach(stream: MediaStream) {
    if (settings.store.source === "picker") return;
    await release(live, false);
    live = null;
    if (testing) await stopTest?.();
    try {
        live = await capture();
        stream.getAudioTracks().forEach(t => {
            stream.removeTrack(t);
            t.stop();
        });
        stream.addTrack(live.track);
        if (settings.store.notify) showToast({ text: await describe(), variant: "success" } as any);
        logger.info("sound attached", live.engine);
    } catch (e: any) {
        logger.error("could not add the sound", e);
        showToast({ text: `Stream sound failed: ${e?.message ?? e}`, variant: "critical" } as any);
    }
}

/* ---------- settings page: status and a sound test ---------- */

let stopTest: (() => Promise<void>) | null = null;

function Status() {
    const [info, setInfo] = useState<AudioInfo | null>(null);
    const [engine, setEngine] = useState<Engine | null | undefined>(undefined);
    const [apps, setApps] = useState<string[]>([]);
    const [level, setLevel] = useState(0);
    const [state, setState] = useState<"idle" | "starting" | "on" | "error">("idle");
    const [error, setError] = useState("");
    const { excludeApps, includeApps, excludeDiscord } = settings.use(["excludeApps", "includeApps", "excludeDiscord", "engine", "source", "output"]);
    const alive = useRef(true);

    const refresh = async () => {
        const [i, e, nodes] = await Promise.all([Native.getInfo(), chooseEngine().catch(() => null), venmicList()]);
        if (!alive.current) return;
        setInfo(i);
        setEngine(e);
        const found = new Set<string>();
        for (const n of nodes) if (n["application.name"]) found.add(String(n["application.name"]));
        for (const st of i.streams) if (st.app) found.add(st.app);
        setApps([...found].filter(a => !DISCORD_APPS.includes(a.toLowerCase()) && !/chromium|vencord/i.test(a)).sort());
    };

    useEffect(() => {
        refresh();
        const t = setInterval(refresh, 4000);
        return () => {
            alive.current = false;
            clearInterval(t);
            stopTest?.();
        };
    }, []);

    const test = async () => {
        if (state === "on" || state === "starting") return stopTest?.();
        if (live) {
            setError("You are streaming right now: the test would take the sound away from it.");
            setState("error");
            return;
        }
        setState("starting");
        setError("");
        let c: Capture | null = null;
        let frame = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        testing = true;
        stopTest = async () => {
            cancelAnimationFrame(frame);
            clearTimeout(timer);
            testing = false;
            stopTest = null;
            if (alive.current) {
                setLevel(0);
                setState(s => (s === "error" ? s : "idle"));
            }
            await release(c);
        };
        try {
            c = await capture();
            const ctx = new AudioContext();
            await ctx.resume().catch(() => { });
            const an = ctx.createAnalyser();
            an.fftSize = 1024;
            ctx.createMediaStreamSource(new MediaStream([c.track])).connect(an);
            const buf = new Float32Array(an.fftSize);
            const prev = stopTest;
            stopTest = async () => {
                ctx.close().catch(() => { });
                await prev?.();
            };
            setState("on");
            const tick = () => {
                an.getFloatTimeDomainData(buf);
                let peak = 0;
                for (const v of buf) peak = Math.max(peak, Math.abs(v));
                setLevel(l => Math.max(peak, l * 0.85));
                frame = requestAnimationFrame(tick);
            };
            tick();
            timer = setTimeout(() => stopTest?.(), 20000);
        } catch (e: any) {
            setError(String(e?.message ?? e));
            setState("error");
            await stopTest?.();
        }
    };

    const addTo = (key: "excludeApps" | "includeApps", app: string) => {
        const list = names(settings.store[key]);
        if (!list.includes(app.toLowerCase())) settings.store[key] = [...list, app.toLowerCase()].join(", ");
    };

    const sink = info?.sinks.find(s => s.name === info.defaultSink);
    const engineText = engine === undefined ? "checking" : engine === "pipewire" ? "PipeWire (venmic)" : engine === "pulse" ? "PulseAudio (pactl)" : "not available";
    const db = level > 0 ? Math.max(0, Math.min(1, (20 * Math.log10(level) + 60) / 60)) : 0;
    const leaving = [...(excludeDiscord ? ["Discord"] : []), ...names(excludeApps)].join(", ") || "nothing";

    return (
        <div className={cl("status")}>
            <Paragraph>
                Share your screen as usual and leave Vesktop's <i>Audio</i> on <i>None</i>: scf2 adds the sound when the
                stream starts. Press <i>Test</i> with some music playing: what moves the meter is what viewers hear.
            </Paragraph>
            <Paragraph className={cl("dim")}>
                {info && !info.ok ? info.error : `${engineText} · ${sink?.description ?? info?.defaultSink ?? "no output"} · leaving out ${leaving}`}
            </Paragraph>
            <div className={cl("test")}>
                <Button size="small" variant={state === "on" ? "dangerSecondary" : "secondary"} onClick={test} disabled={state === "starting"}>
                    {state === "on" ? "Stop" : state === "starting" ? "Starting" : "Test"}
                </Button>
                <div className={cl("meter")}><i style={{ width: `${(db * 100).toFixed(1)}%` }} /></div>
            </div>
            {state === "error" && <Paragraph className={cl("error")}>{error}</Paragraph>}
            {apps.length > 0 && (
                <div className={cl("apps")}>
                    <Heading tag="h5">Playing now</Heading>
                    {apps.map(a => (
                        <div key={a} className={cl("app")}>
                            <span>{a}</span>
                            <Button size="min" variant="secondary" onClick={() => addTo("excludeApps", a)} disabled={names(excludeApps).includes(a.toLowerCase())}>Leave out</Button>
                            <Button size="min" variant="secondary" onClick={() => addTo("includeApps", a)} disabled={names(includeApps).includes(a.toLowerCase())}>Share only</Button>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

/* ---------- the block in Vesktop's share window ---------- */

const SOURCE_OPTIONS = [
    { label: "Everything you hear, except Discord", value: "everything" },
    { label: "Only scf2's app list", value: "apps" },
    { label: "Vesktop's list below", value: "picker" }
];

// a plain heading and Discord's own drop-down, like the rest of the share window
function PickerBlock() {
    const { source, output, excludeDiscord, includeApps, volume } = settings.use(["source", "output", "excludeDiscord", "includeApps", "volume"]);
    const ours = source !== "picker";

    // Vesktop's own audio list does nothing while scf2 decides
    useEffect(() => {
        const list = document.querySelector<HTMLElement>(".vcd-screen-picker-audio-sources");
        list?.classList.toggle(cl("muted-list"), ours);
        return () => list?.classList.remove(cl("muted-list"));
    }, [ours]);

    const detail = !ours
        ? "Pick the sources below."
        : [
            source === "apps" ? (names(includeApps).join(", ") || "no apps listed yet") : (output === "all" ? "every output" : "your current output"),
            excludeDiscord ? "without Discord" : "with Discord",
            volume !== 100 ? `${volume}%` : ""
        ].filter(Boolean).join(" · ");

    return (
        <section className={cl("picker")}>
            <Heading tag="h5">Stream sound</Heading>
            <Select
                options={SOURCE_OPTIONS}
                isSelected={v => v === source}
                select={v => (settings.store.source = v)}
                serialize={v => v}
            />
            <Paragraph className={cl("dim")}>{detail}</Paragraph>
        </section>
    );
}

let pickerObserver: MutationObserver | null = null;

function injectIntoPicker(root: ParentNode) {
    const list = root.querySelector?.(".vcd-screen-picker-audio-sources");
    if (!list || list.previousElementSibling?.classList.contains(cl("picker-host"))) return;
    const host = document.createElement("div");
    host.className = cl("picker-host");
    list.parentElement!.insertBefore(host, list);
    const reactRoot = createRoot(host);
    reactRoot.render(<PickerBlock />);
    // unmount when the share window closes
    const gone = new MutationObserver(() => {
        if (host.isConnected) return;
        gone.disconnect();
        reactRoot.unmount();
    });
    gone.observe(document.body, { childList: true, subtree: true });
}

// the plugin was called ScreenshareAudio: keep its settings and whether it was on
migratePluginSettings("scf2", "ScreenshareAudio");

export default definePlugin({
    name: "scf2",
    description: "Sound for screen sharing in Vesktop on Linux: what you hear, without Discord's own sound. PipeWire and PulseAudio.",
    authors: [{ name: "upidddd", id: 0n }],
    tags: ["Media", "Voice"],
    settings,

    flux: {
        // the stream ended: the sound goes back to normal
        STREAM_CLOSE({ streamKey }: { streamKey: string; }) {
            if (!live || streamKey?.split(":").at(-1) !== UserStore.getCurrentUser()?.id) return;
            const c = live;
            live = null;
            release(c);
        }
    },

    start() {
        if (!IS_VESKTOP || !navigator.mediaDevices?.getDisplayMedia) return;
        Native.stopPulse().catch(() => { }); // leftovers of a crash
        // Vesktop's share window is drawn outside Discord's code, so the block goes in when it appears
        pickerObserver = new MutationObserver(records => {
            for (const r of records) for (const n of r.addedNodes) if (n instanceof HTMLElement) injectIntoPicker(n);
        });
        pickerObserver.observe(document.body, { childList: true, subtree: true });
        originalGetDisplayMedia = navigator.mediaDevices.getDisplayMedia;
        const original = originalGetDisplayMedia;
        navigator.mediaDevices.getDisplayMedia = async function (opts) {
            const stream = await original.call(this, opts);
            await attach(stream);
            return stream;
        };
    },

    stop() {
        pickerObserver?.disconnect();
        pickerObserver = null;
        document.querySelectorAll("." + cl("picker-host")).forEach(el => el.remove());
        if (originalGetDisplayMedia) navigator.mediaDevices.getDisplayMedia = originalGetDisplayMedia;
        originalGetDisplayMedia = null;
        stopTest?.();
        const c = live;
        live = null;
        release(c);
    }
});
