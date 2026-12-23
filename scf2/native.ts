/*
 * scf2: the main process part, system info and the PulseAudio route.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChildProcess, execFile, spawn } from "child_process";
import { app, IpcMainInvokeEvent } from "electron";

// The PulseAudio route (also works on PipeWire through pipewire-pulse):
//   null sink "vesktop_share_sink"  <- what the stream hears
//   combine sink "vesktop_share_mix" -> your output + vesktop_share_sink
//   remap source "vencord_screen_share", shown as "vencord-screen-share" <- monitor of vesktop_share_sink (Vesktop picks it up by that name)
// Apps that should be heard are moved to the combine sink, so you still hear them; Discord stays where it is.
const SINK = "vesktop_share_sink";
const MIX = "vesktop_share_mix";
const SOURCE = "vencord_screen_share";
const ENV = { ...process.env, LC_ALL: "C" };

export interface AppStream {
    index: number;
    sink: string;
    app: string;
    binary: string;
    pid: string;
    media: string;
}

export interface AudioInfo {
    ok: boolean;
    error?: string;
    server: string;
    pipewire: boolean;
    defaultSink: string;
    sinks: { name: string; description: string; }[];
    streams: AppStream[];
}

export interface PulseRule {
    output: "default" | "all";
    mode: "everything" | "apps";
    exclude: string[]; // lower-case app names or binaries
    include: string[];
    excludeSelf: boolean; // Vesktop's own sound: calls, notifications
}

function pactl(args: string[], timeout = 5000) {
    return new Promise<string>((resolve, reject) =>
        execFile("pactl", args, { timeout, env: ENV, maxBuffer: 8 << 20 }, (err, out, errOut) =>
            err ? reject(new Error((errOut || err.message).trim())) : resolve(out)
        )
    );
}

const json = async (args: string[]) => JSON.parse(await pactl(["-f", "json", ...args]));

async function readSinks() {
    const list: any[] = await json(["list", "sinks"]);
    return list.map(s => ({ index: Number(s.index), name: String(s.name), description: String(s.description ?? s.name) }));
}

async function readStreams(sinks?: { index: number; name: string; }[]): Promise<AppStream[]> {
    sinks ??= await readSinks();
    const byIndex = new Map(sinks.map(s => [s.index, s.name]));
    const list: any[] = await json(["list", "sink-inputs"]);
    // streams owned by a module (the combine sink's own outputs, loopbacks) are not apps
    return list.filter(i => i.owner_module == null || i.owner_module === "").map(i => {
        const p = i.properties ?? {};
        return {
            index: Number(i.index),
            sink: byIndex.get(Number(i.sink)) ?? String(i.sink),
            app: String(p["application.name"] ?? ""),
            binary: String(p["application.process.binary"] ?? ""),
            pid: String(p["application.process.id"] ?? ""),
            media: String(p["media.name"] ?? "")
        };
    });
}

export async function getInfo(_: IpcMainInvokeEvent): Promise<AudioInfo> {
    try {
        const info = await json(["info"]);
        const sinks = await readSinks();
        const streams = await readStreams(sinks);
        const server = String(info.server_name ?? "");
        return {
            ok: true,
            server,
            pipewire: /pipewire/i.test(server),
            defaultSink: String(info.default_sink_name ?? ""),
            sinks: sinks.filter(s => s.name !== SINK && s.name !== MIX).map(({ name, description }) => ({ name, description })),
            streams: streams.filter(s => s.sink !== SINK)
        };
    } catch (e: any) {
        const missing = e?.code === "ENOENT" || /ENOENT/.test(String(e?.message));
        return {
            ok: false,
            error: missing ? "pactl is not installed (package pulseaudio-utils)" : String(e?.message ?? e),
            server: "",
            pipewire: false,
            defaultSink: "",
            sinks: [],
            streams: []
        };
    }
}

const CAPTURE_NAMES = ["vencord-screen-share", "vencord_screen_share"];

/* ---------- keeping the capture on the capture device ---------- */

// Vesktop's own recording streams (source outputs), by index
export async function captureStreams(_?: IpcMainInvokeEvent): Promise<number[]> {
    const pids = new Set(app.getAppMetrics().map(m => String(m.pid)));
    const list: any[] = await json(["list", "source-outputs"]).catch(() => []);
    return list.filter(o => pids.has(String(o.properties?.["application.process.id"] ?? ""))).map(o => Number(o.index));
}

// Chromium opens the capture device by name, but PipeWire's session manager can link that stream to the default
// microphone instead, so viewers hear the mic. Every Vesktop recording stream that appeared after `before` is moved
// onto `source`. Returns how many were moved.
export async function pinCapture(_: IpcMainInvokeEvent, before: number[], source: string): Promise<number> {
    const known = new Set(before);
    const sources: any[] = await json(["list", "sources"]);
    const target = sources.find(x => x.name === source);
    if (!target) throw new Error(`capture device ${source} not found`);
    let moved = 0;
    guarded = [];
    // the stream shows up a moment after getUserMedia resolves
    for (let tries = 0; tries < 20; tries++) {
        const pids = new Set(app.getAppMetrics().map(m => String(m.pid)));
        const list: any[] = await json(["list", "source-outputs"]);
        // only the stream that asked for the capture device: Discord re-opens your microphone when a stream starts,
        // and that stream must stay on the microphone
        const fresh = list.filter(o => !known.has(Number(o.index)) && pids.has(String(o.properties?.["application.process.id"] ?? ""))
            && wantsCapture(o, source));
        // our getUserMedia opened exactly one stream: take the newest, never more
        const o = fresh.sort((x, y) => Number(y.index) - Number(x.index))[0];
        if (o) {
            guarded.push(Number(o.index));
            if (Number(o.source) !== Number(target.index)) {
                await pactl(["move-source-output", String(o.index), source]).catch(() => { });
                moved++;
            }
            break;
        }
        await new Promise(r => setTimeout(r, 50));
    }
    startGuard(source);
    return moved;
}

// A recording stream that asked for the capture device (Chromium puts the device it opened in target.object).
function wantsCapture(o: any, source: string) {
    const t = String(o.properties?.["target.object"] ?? "");
    return t === source || t === source.replace(/_/g, "-") || t === source.replace(/-/g, "_");
}

// While the stream runs, two things are kept true:
//  - the capture stream reads the capture device (moved back if it drifts, muted while the device is gone, so the
//    microphone can not end up in the stream);
//  - nothing else of Vesktop's reads the capture device. When your microphone blinks out for a moment (it happens
//    as a stream starts), PipeWire's session manager re-links Discord's microphone stream to some other source and
//    may pick the capture device: the voice chat then carries the computer's sound. It is moved back to the
//    microphone it asked for at once.
// pactl subscribe triggers a check on every change, a one-second poll catches anything missed.
let guarded: number[] = [];
let guardSource = "";
let guardTimer: ReturnType<typeof setInterval> | null = null;
let guardWatch: ChildProcess | null = null;
let guardBusy = false;
let guardAgain = false;

async function checkCapture() {
    if (guardBusy) {
        guardAgain = true;
        return;
    }
    guardBusy = true;
    try {
        do {
            guardAgain = false;
            const source = guardSource;
            if (!source) return;
            const sources: any[] = await json(["list", "sources"]);
            const target = sources.find(x => x.name === source);
            const names = new Map(sources.map(x => [Number(x.index), String(x.name)]));
            const pids = new Set(app.getAppMetrics().map(m => String(m.pid)));
            const outputs: any[] = await json(["list", "source-outputs"]);
            for (const o of outputs) {
                if (!pids.has(String(o.properties?.["application.process.id"] ?? ""))) continue;
                const idx = String(o.index);
                if (guarded.includes(Number(o.index))) {
                    // our capture stream: on the capture device, muted while the device is gone
                    if (!target) {
                        if (!o.mute) await pactl(["set-source-output-mute", idx, "1"]).catch(() => { });
                        continue;
                    }
                    if (Number(o.source) !== Number(target.index)) await pactl(["move-source-output", idx, source]).catch(() => { });
                    if (o.mute) await pactl(["set-source-output-mute", idx, "0"]).catch(() => { });
                } else if (target && Number(o.source) === Number(target.index)) {
                    // anything else of Vesktop's on the capture device is Discord's microphone (or another recording)
                    // that got re-linked: back to the microphone it asked for, or the default input
                    const asked = String(o.properties?.["target.object"] ?? "");
                    const back = [...names.values()].includes(asked) && !CAPTURE_NAMES.includes(asked)
                        ? asked
                        : (await pactl(["get-default-source"]).catch(() => "")).trim();
                    if (back && !CAPTURE_NAMES.includes(back)) await pactl(["move-source-output", idx, back]).catch(() => { });
                }
            }
        } while (guardAgain);
    } catch { } finally {
        guardBusy = false;
    }
}

function startGuard(source: string) {
    stopGuardTimer();
    guardSource = source;
    guardTimer = setInterval(checkCapture, 1000);
    guardWatch = spawn("pactl", ["subscribe"], { env: ENV });
    guardWatch.stdout?.on("data", (d: Buffer) => {
        if (/on (source-output|source) /.test(d.toString())) checkCapture();
    });
    guardWatch.on("error", () => { });
    checkCapture();
}

function stopGuardTimer() {
    if (guardTimer) clearInterval(guardTimer);
    guardTimer = null;
    guardWatch?.kill();
    guardWatch = null;
    guardSource = "";
}

export function releaseCapture(_?: IpcMainInvokeEvent) {
    stopGuardTimer();
    guarded = [];
}

/* ---------- the PulseAudio route ---------- */

let rule: PulseRule | null = null;
let target = ""; // the output the apps play to
let moved = new Map<number, string>(); // stream -> sink it came from
let watcher: ChildProcess | null = null;

// the same names as on the PipeWire side: "firefox" also finds the binary firefox-bin
const matches = (s: AppStream, names: string[]) =>
    names.some(n => n && (s.app.toLowerCase() === n || s.binary.toLowerCase() === n || s.binary.toLowerCase().replace(/-bin$/, "") === n || s.app.toLowerCase().includes(n)));

function wanted(s: AppStream, pids: Set<string>) {
    if (!rule || s.sink === SINK || s.sink === MIX) return false;
    if (rule.output === "default" && s.sink !== target) return false;
    if (pids.has(s.pid) || matches(s, rule.exclude)) return false;
    return rule.mode === "everything" || matches(s, rule.include);
}

let ownPids = new Set<string>();

async function routeStreams() {
    if (!rule) return;
    for (const s of await readStreams()) {
        if (moved.has(s.index) || !wanted(s, ownPids)) continue;
        try {
            await pactl(["move-sink-input", String(s.index), MIX]);
            moved.set(s.index, s.sink);
        } catch { }
    }
}

let pending: ReturnType<typeof setTimeout> | null = null;
function watch() {
    watcher?.kill();
    watcher = spawn("pactl", ["subscribe"], { env: ENV });
    watcher.stdout?.on("data", (d: Buffer) => {
        if (!/'new' on sink-input/.test(d.toString())) return;
        if (pending) clearTimeout(pending);
        pending = setTimeout(() => routeStreams().catch(() => { }), 150);
    });
    watcher.on("error", () => { });
}

// Removes what an earlier run left behind (after a crash, for example).
async function cleanLeftovers() {
    const list = await pactl(["list", "short", "modules"]).catch(() => "");
    for (const line of list.split("\n")) {
        if (!line.includes(SINK) && !line.includes(MIX) && !line.includes(SOURCE)) continue;
        const id = line.split("\t")[0];
        if (id) await pactl(["unload-module", id]).catch(() => { });
    }
}

export async function startPulse(_: IpcMainInvokeEvent, newRule: PulseRule) {
    await stopPulse(_);
    await cleanLeftovers();
    const info = await json(["info"]);
    target = String(info.default_sink_name ?? "");
    if (!target) throw new Error("No output device found");
    rule = newRule;
    // every process of this Vesktop: Discord's own sound plays from its audio service
    ownPids = new Set(newRule.excludeSelf ? app.getAppMetrics().map(m => String(m.pid)) : []);

    const load = (args: string[]) => pactl(["load-module", ...args]);
    try {
        await load(["module-null-sink", `sink_name=${SINK}`, "rate=48000", "channels=2", "sink_properties=device.description=scf2-capture"]);
        await load(["module-remap-source", `master=${SINK}.monitor`, `source_name=${SOURCE}`, "source_properties=device.description=vencord-screen-share"]);
        await load(["module-combine-sink", `sink_name=${MIX}`, `slaves=${target},${SINK}`, "rate=48000", "channels=2", "sink_properties=device.description=scf2-mix"]);
        await routeStreams();
    } catch (e) {
        await stopPulse(); // a half-built route would stay until the next start
        throw e;
    }
    watch();
    return { target, moved: moved.size };
}

export async function stopPulse(_?: IpcMainInvokeEvent) {
    watcher?.kill();
    watcher = null;
    rule = null;
    // apps go back to where they played before
    for (const [index, sink] of moved) await pactl(["move-sink-input", String(index), sink]).catch(() => { });
    moved = new Map();
    await cleanLeftovers();
}
