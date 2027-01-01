/*
 * This file is part of Betaflight.
 *
 * Betaflight is free software. You can redistribute this software
 * and/or modify this software under the terms of the GNU General
 * Public License as published by the Free Software Foundation,
 * either version 3 of the License, or (at your option) any later
 * version.
 *
 * Betaflight is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 *
 * See the GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public
 * License along with this software.
 *
 * If not, see <http://www.gnu.org/licenses/>.
 */

// Motor and servo pin assignment for the Servos tab. Pins are read from the
// CLI (the `resource` and `timer` dumps and `timer <pad> list`, see
// resourceCli.ts), edited locally, and written back on Save as `timer` and
// `resource` lines followed by `save`.
//
// Assignments are keyed by the CLI resource name, e.g. "MOTOR 1" or
// "SERVO 2" (1-based, as the CLI prints them), and map to a pad such as
// "B00", or PIN_NONE. A pad's timer is picked by its alternate function
// (AF); a servo may move a pad to another AF ("B00/AF1"). Motors always use
// the board's default AF and DMA option, since DShot DMA needs both: a
// `timer` change clears the pad's DMA option, so it is restored with them.

import type { ResourceEntry, TimerDumpEntry, TimerOption } from "./resourceCli";

export const PIN_NONE = "NONE";

export interface PadTimer {
    timer: number;
    channel: number;
    complementary?: boolean;
}

export interface PinConflict {
    /** true: same timer channel, never works; false: a motor/servo timer share */
    hard: boolean;
    timer: number;
    channel: number;
    /** the output it clashes with, e.g. "MOTOR 1" */
    with: string;
    /** the pad that output is on */
    withPad: string;
}

export interface PinState {
    assignments: Map<string, string>;
    afs: Map<string, number>;
}

export interface PinHardware {
    /** default AF of changed pads (parseTimerDefaults of `diff hardware defaults`) */
    timerAfs?: Map<string, number>;
    /** default DMA option of changed pads (parseDmaPinDefaults) */
    dmaPins?: Map<string, string>;
    /** current DMA options (parseDmaPins of `dma`) */
    currentDma?: Map<string, string>;
}

export interface PinModel {
    assignments: Map<string, string>;
    afs: Map<string, number>;
    otherOwners: Map<string, string>;
    padTimers: Map<string, PadTimer>;
    padTimerOptions: Map<string, TimerOption[]>;
    defaultAfs: Map<string, number>;
    defaultDma: Map<string, string>;
    dmaChanged: Set<string>;
    timerPads: string[];
}

export interface PinOption {
    value: string;
    pad: string | null;
    timer: PadTimer | null;
    alt: boolean;
    owner: string | null;
    conflict: PinConflict | null;
    noTimer?: boolean;
}

interface PadChoice {
    af: number | null;
    timer: PadTimer | null;
    alt: boolean;
}

const ASSIGNABLE = new Set(["MOTOR", "SERVO"]);

/** "MOTOR 1" -> { kind: "MOTOR", index: 1 } */
export function parsePinKey(key: string): { kind: string; index: number } {
    const [kind, index] = key.split(" ");
    return { kind, index: Number(index) };
}

/** Dropdown value for `pad` on `af`; the configured AF is just the pad. */
export function encodePinValue(model: PinModel, pad: string, af: number | null | undefined): string {
    return pad === PIN_NONE || af == null || af === model.afs.get(pad) ? pad : `${pad}/AF${af}`;
}

function decodePinValue(model: PinModel, value: string): { pad: string; af: number | null } {
    const [pad, afPart] = value.split("/AF");
    return { pad, af: afPart == null ? (model.afs.get(pad) ?? null) : Number(afPart) };
}

/**
 * @param resources - parseResourceShow() of `resource`
 * @param timers - parseTimerDump()
 * @param padTimerOptions - parseTimerOptions() per pad
 * @param hardware - defaults from `diff hardware defaults` and the current DMA options
 */
export function buildPinModel(
    resources: ResourceEntry[] | null | undefined,
    timers: TimerDumpEntry[] | null | undefined,
    padTimerOptions: Map<string, TimerOption[]> = new Map(),
    hardware: PinHardware = {},
): PinModel {
    const { assignments, otherOwners } = splitResources(resources);
    const { padTimers, afs, timerPads } = readPadTimers(timers, padTimerOptions);
    const { defaultAfs, defaultDma } = padDefaults(afs, hardware);
    const dmaChanged = new Set(hardware.dmaPins?.keys() ?? []);
    return { assignments, afs, otherOwners, padTimers, padTimerOptions, defaultAfs, defaultDma, dmaChanged, timerPads };
}

// Motor/servo pins by resource key; every other claimed pad by its owner.
function splitResources(resources: ResourceEntry[] | null | undefined) {
    const assignments = new Map<string, string>();
    const otherOwners = new Map<string, string>();
    for (const entry of resources ?? []) {
        if (entry.peripheral === "FREE") {
            continue;
        }
        if (ASSIGNABLE.has(entry.peripheral) && entry.index != null) {
            assignments.set(`${entry.peripheral} ${entry.index}`, entry.pad);
        } else {
            otherOwners.set(entry.pad, entry.index == null ? entry.peripheral : `${entry.peripheral} ${entry.index}`);
        }
    }
    return { assignments, otherOwners };
}

// Each timer pad's configured timer and AF, keeping only timers the pad has.
function readPadTimers(timers: TimerDumpEntry[] | null | undefined, padTimerOptions: Map<string, TimerOption[]>) {
    const padTimers = new Map<string, PadTimer>();
    const afs = new Map<string, number>();
    const timerPads: string[] = [];
    for (const entry of timers ?? []) {
        timerPads.push(entry.pad);
        if (entry.timer == null || entry.channel == null || !isListedTimer(padTimerOptions, entry)) {
            continue;
        }
        const timer: PadTimer = { timer: entry.timer, channel: entry.channel };
        padTimers.set(entry.pad, entry.complementary ? { ...timer, complementary: true } : timer);
        afs.set(entry.pad, entry.af);
    }
    return { padTimers, afs, timerPads };
}

// Each timer pad's AF and DMA option on the board's defaults.
function padDefaults(afs: Map<string, number>, hardware: PinHardware) {
    const defaultAfs = new Map<string, number>();
    const defaultDma = new Map<string, string>();
    for (const [pad, af] of afs) {
        defaultAfs.set(pad, hardware.timerAfs?.get(pad) ?? af);
        defaultDma.set(pad, hardware.dmaPins?.get(pad) ?? hardware.currentDma?.get(pad) ?? PIN_NONE);
    }
    return { defaultAfs, defaultDma };
}

// A target can point a pad at a timer the MCU doesn't have on it (an
// out-of-range occurrence in TIMER_PIN_MAP); the pad then has no timer and
// the dump prints garbage for it. Trust a configured timer only when the
// pad's `timer <pad> list` has it (or wasn't read).
function isListedTimer(padTimerOptions: Map<string, TimerOption[]>, entry: TimerDumpEntry): boolean {
    const options = padTimerOptions.get(entry.pad);
    if (!options?.length) {
        return true;
    }
    return options.some((o) => o.af === entry.af && o.timer === entry.timer && o.channel === entry.channel);
}

export function initialPinState(model: PinModel): PinState {
    return { assignments: new Map(model.assignments), afs: new Map(model.afs) };
}

/** Timer and channel of `pad` on `af` (its configured AF when omitted). */
function padTimerAt(model: PinModel, pad: string, af: number | null | undefined): PadTimer | null {
    if (af == null || af === model.afs.get(pad)) {
        return model.padTimers.get(pad) ?? null;
    }
    const option = model.padTimerOptions.get(pad)?.find((o) => o.af === af);
    return option ? { timer: option.timer, channel: option.channel, complementary: option.complementary } : null;
}

// Motors past the mixer's motor count are never started, so their pads hold
// no timer. 0 = count unknown: treat every motor as running.
function claimsTimer(key: string, motorCount: number): boolean {
    const { kind, index } = parsePinKey(key);
    return kind !== "MOTOR" || !motorCount || index <= motorCount;
}

function ownerOfPad(assignments: Map<string, string>, pad: string): string | null {
    for (const [key, assigned] of assignments) {
        if (assigned === pad) {
            return key;
        }
    }
    return null;
}

export interface PinTimerConflictArgs {
    model: PinModel;
    state: PinState;
    key: string;
    pad: string;
    af?: number | null;
    motorCount?: number;
    /** the output that picking `pad` moves off it */
    displaced?: string | null;
}

/**
 * Timer conflict of putting `key` on `pad` with `af`, against every other
 * running output except `displaced`.
 *   - same timer and channel: never works (hard);
 *   - a motor and a servo on one timer: the timer runs at one rate, so one
 *     of them is wrong (soft; offered only in expert mode).
 */
export function pinTimerConflict({
    model,
    state,
    key,
    pad,
    af = null,
    motorCount = 0,
    displaced = null,
}: PinTimerConflictArgs): PinConflict | null {
    const own = padTimerAt(model, pad, af);
    if (!own) {
        return null;
    }
    const kind = parsePinKey(key).kind;
    let soft: PinConflict | null = null;
    for (const [other, otherPad] of state.assignments) {
        if (other === key || other === displaced || otherPad === PIN_NONE || !claimsTimer(other, motorCount)) {
            continue;
        }
        const theirs = padTimerAt(model, otherPad, state.afs.get(otherPad));
        if (theirs?.timer !== own.timer) {
            continue;
        }
        if (theirs.channel === own.channel) {
            return { hard: true, timer: own.timer, channel: own.channel, with: other, withPad: otherPad };
        }
        if (!soft && parsePinKey(other).kind !== kind) {
            soft = { hard: false, timer: own.timer, channel: own.channel, with: other, withPad: otherPad };
        }
    }
    return soft;
}

export interface PinRowArgs {
    model: PinModel;
    state: PinState;
    key: string;
    motorCount?: number;
}

/** Conflict of the pin `key` currently holds, for the row warning. */
export function rowPinConflict({ model, state, key, motorCount = 0 }: PinRowArgs): PinConflict | null {
    const pad = state.assignments.get(key);
    if (!pad || pad === PIN_NONE || !claimsTimer(key, motorCount)) {
        return null;
    }
    return pinTimerConflict({ model, state, key, pad, af: state.afs.get(pad), motorCount });
}

/** Dropdown value of the pin `key` holds. */
export function currentPinValue(model: PinModel, state: PinState, key: string): string {
    const pad = state.assignments.get(key) ?? PIN_NONE;
    return encodePinValue(model, pad, state.afs.get(pad));
}

// The timer choices of `pad` for `kind`: motors get the board's default AF;
// servos the configured AF plus every other AF that reaches a different
// timer channel. DShot (without bitbang) needs a DMA stream on the pad, so
// motors only get pads the board gives a DMA option by default; many boards
// leave their servo pads without one.
function padChoices(model: PinModel, pad: string, kind: string): PadChoice[] {
    if (kind === "MOTOR") {
        const af = model.defaultAfs.get(pad);
        if (af == null || (model.defaultDma.get(pad) ?? PIN_NONE) === PIN_NONE) {
            return [];
        }
        return [{ af, timer: padTimerAt(model, pad, af), alt: false }];
    }
    // A pad whose configured timer isn't real only has its listed timers.
    const configured = model.padTimers.get(pad);
    const choices: PadChoice[] = configured ? [{ af: model.afs.get(pad) ?? null, timer: configured, alt: false }] : [];
    const seen = new Set(configured ? [`${configured.timer}:${configured.channel}`] : []);
    for (const option of model.padTimerOptions.get(pad) ?? []) {
        const id = `${option.timer}:${option.channel}`;
        if (!seen.has(id)) {
            seen.add(id);
            choices.push({ af: option.af, timer: padTimerAt(model, pad, option.af), alt: true });
        }
    }
    return choices;
}

export interface PinOptionsArgs extends PinRowArgs {
    expertMode?: boolean;
}

interface OptionsContext extends Required<PinOptionsArgs> {
    kind: string;
    currentValue: string;
    currentPad: string;
}

/**
 * Pins `key` can move to: pads with a timer that no other peripheral
 * (UART, LED strip, ...) owns, and for servos each pad's other timers. A pad
 * held by another motor or servo is offered and moves that output to NONE.
 * Choices that would share a timer channel are dropped; a motor/servo timer
 * share only shows in expert mode. The current pin is always listed.
 */
export function pinOptions({ model, state, key, motorCount = 0, expertMode = false }: PinOptionsArgs): PinOption[] {
    const ctx: OptionsContext = {
        model,
        state,
        key,
        motorCount,
        expertMode,
        kind: parsePinKey(key).kind,
        currentValue: currentPinValue(model, state, key),
        currentPad: state.assignments.get(key) ?? PIN_NONE,
    };
    const options: PinOption[] = [{ value: PIN_NONE, pad: null, timer: null, alt: false, owner: null, conflict: null }];
    for (const pad of candidatePads(ctx)) {
        options.push(...padOptions(ctx, pad));
    }
    if (!options.some((option) => option.value === ctx.currentValue)) {
        options.push(currentPinFallback(ctx));
    }
    return options;
}

// Pads worth listing for ctx.key, sorted; the current pad always included.
function candidatePads({ model, currentPad }: OptionsContext): string[] {
    const pads = [...new Set(model.timerPads)].sort((a, b) => a.localeCompare(b));
    if (currentPad !== PIN_NONE && !pads.includes(currentPad)) {
        pads.push(currentPad);
    }
    return pads.filter((pad) => !model.otherOwners.has(pad) || pad === currentPad);
}

// The choices on `pad` ctx.key may take, minus timer clashes it can't have.
function padOptions(ctx: OptionsContext, pad: string): PinOption[] {
    const { model, state, key, motorCount, expertMode, kind, currentValue } = ctx;
    const owner = ownerOfPad(state.assignments, pad);
    const options: PinOption[] = [];
    for (const choice of padChoices(model, pad, kind)) {
        const value = encodePinValue(model, pad, choice.af);
        const conflict = pinTimerConflict({ model, state, key, pad, af: choice.af, motorCount, displaced: owner });
        if (value !== currentValue && conflict && (conflict.hard || !expertMode)) {
            continue;
        }
        options.push({
            value,
            pad,
            timer: choice.timer,
            alt: choice.alt,
            owner: owner === key ? null : owner,
            conflict,
        });
    }
    return options;
}

// The current pin when no choice lists it: one this output isn't offered (a
// motor on a pad without a default DMA option, an alternate AF the scan
// didn't report), or a pad left without a working timer.
function currentPinFallback({ model, state, currentPad, currentValue }: OptionsContext): PinOption {
    const timer = currentPad === PIN_NONE ? null : padTimerAt(model, currentPad, state.afs.get(currentPad));
    return {
        value: currentValue,
        pad: currentPad,
        timer,
        alt: currentValue !== currentPad,
        owner: null,
        conflict: null,
        noTimer: currentPad !== PIN_NONE && timer == null,
    };
}

/**
 * `state` with `key` on the pin `value` (a pad, "B00/AF1", or PIN_NONE). Any
 * other output on that pad moves to NONE, as the firmware would leave both
 * claiming it otherwise; pads left without an output return to their
 * configured AF.
 */
export function selectPin(model: PinModel, state: PinState, key: string, value: string): PinState {
    const assignments = new Map(state.assignments);
    const afs = new Map(state.afs);
    const { pad, af } = decodePinValue(model, value);
    if (pad !== PIN_NONE) {
        for (const [other, assigned] of assignments) {
            if (other !== key && assigned === pad) {
                assignments.set(other, PIN_NONE);
            }
        }
        if (af != null) {
            afs.set(pad, af);
        }
    }
    assignments.set(key, pad);
    const previous = state.assignments.get(key);
    if (previous && previous !== pad && previous !== PIN_NONE) {
        const configured = model.afs.get(previous);
        if (configured == null) {
            afs.delete(previous);
        } else {
            afs.set(previous, configured);
        }
    }
    return { assignments, afs };
}

function compareKeys(a: string, b: string): number {
    const ka = parsePinKey(a);
    const kb = parsePinKey(b);
    return ka.kind === kb.kind ? ka.index - kb.index : ka.kind.localeCompare(kb.kind);
}

// `dma pin` lines putting motor pads back on their default DMA option. A
// `timer` change clears the option, and a pad a servo left on another AF
// lost it, so restore it whenever a motor lands on a pad that needs it.
function motorDmaLines(model: PinModel, state: PinState, timerChanged: Set<string>): string[] {
    const lines: string[] = [];
    for (const [key, pad] of state.assignments) {
        if (pad === PIN_NONE || parsePinKey(key).kind !== "MOTOR") {
            continue;
        }
        const movedHere = model.assignments.get(key) !== pad;
        const needsRestore = timerChanged.has(pad) || (movedHere && model.dmaChanged.has(pad));
        const option = model.defaultDma.get(pad) ?? PIN_NONE;
        if (needsRestore && option !== PIN_NONE && state.afs.get(pad) === model.defaultAfs.get(pad)) {
            lines.push(`dma pin ${pad} ${option}`);
        }
    }
    return lines.sort((a, b) => a.localeCompare(b));
}

/**
 * CLI lines that turn the model's pins into `state`: AF changes, motor DMA
 * restores, then every changed output released, then the new pins.
 * Releasing first matters: `resource` only clears a pad's previous owner
 * when both are the same kind, so a motor taking a servo's pad would
 * otherwise leave both claiming it.
 */
export function pinChangeLines(model: PinModel, state: PinState): string[] {
    const initial = model.assignments;
    const staged = state.assignments;
    const timerChanges = [...state.afs]
        .filter(([pad, af]) => af !== model.afs.get(pad))
        .sort(([a], [b]) => a.localeCompare(b));
    const timerLines = timerChanges.map(([pad, af]) => `timer ${pad} AF${af}`);
    const dmaLines = motorDmaLines(model, state, new Set(timerChanges.map(([pad]) => pad)));
    const keys = [...new Set([...initial.keys(), ...staged.keys()])].sort(compareKeys);
    const changed = keys.filter((key) => (initial.get(key) ?? PIN_NONE) !== (staged.get(key) ?? PIN_NONE));
    const release = changed.filter((key) => (initial.get(key) ?? PIN_NONE) !== PIN_NONE);
    const assign = changed.filter((key) => (staged.get(key) ?? PIN_NONE) !== PIN_NONE);
    return [
        ...timerLines,
        ...dmaLines,
        ...release.map((key) => `resource ${key} ${PIN_NONE}`),
        ...assign.map((key) => `resource ${key} ${staged.get(key)}`),
    ];
}

/**
 * The resource each pad belongs to on the board's defaults, e.g. B04 ->
 * "MOTOR 3". Taken from the target config, so it usually matches the
 * silkscreen, and stays known after the pins have been changed or cleared.
 * @param resources - parsed `resource` dump
 * @param defaults - parseResourceDefaults()
 * @returns pad -> "MOTOR 3"
 */
export function buildPadDefaults(
    resources: ResourceEntry[] | null | undefined,
    defaults: Map<string, string> | null | undefined,
): Map<string, string> {
    const byKey = new Map<string, string>();
    for (const entry of resources ?? []) {
        if (entry.peripheral !== "FREE") {
            byKey.set(entry.index == null ? entry.peripheral : `${entry.peripheral} ${entry.index}`, entry.pad);
        }
    }
    for (const [key, pad] of defaults ?? []) {
        byKey.set(key, pad);
    }
    const padDefaults = new Map<string, string>();
    for (const [key, pad] of byKey) {
        if (pad !== PIN_NONE && !padDefaults.has(pad)) {
            padDefaults.set(pad, key);
        }
    }
    return padDefaults;
}
