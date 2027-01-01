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

// Parsers for the CLI output the Servos tab reads through the MSP CLI path
// (useMspCliSession.send): `resource`, the `timer` dump, `timer <pad> list`,
// `dma` and `diff hardware defaults`. Test fixtures are bench captures.

/** CLI reply: an array of lines, or one multi-line string. */
export type CliOutput = string[] | string;

export interface ResourceEntry {
    pad: string;
    peripheral: string;
    index: number | null;
}

export interface TimerDumpEntry {
    pad: string;
    af: number;
    timer: number | null;
    channel: number | null;
    complementary?: boolean;
}

export interface TimerOption {
    af: number;
    timer: number;
    channel: number;
    complementary: boolean;
}

function toLines(input: CliOutput): string[] {
    return Array.isArray(input) ? input : input.split(/\r?\n/);
}

// Peripheral line body: "FREE", "NAME" or "NAME INDEX". NAME is upper-case
// letters and underscores (GYRO_CS, LED_STRIP, MOTOR, SERIAL_TX, ...). A UART
// name with its number inside ("UART6_RX") gets that number as its index.
function parsePeripheralBody(body: string): Omit<ResourceEntry, "pad"> | null {
    const trimmed = body.trim();
    if (!trimmed || trimmed === "FREE") {
        return { peripheral: "FREE", index: null };
    }
    const m = /^([A-Z][A-Z0-9_]*)(?:\s+(\d+))?$/.exec(trimmed);
    if (!m) {
        return null;
    }
    const peripheral = m[1];
    let index = m[2] ? Number(m[2]) : null;
    if (index === null) {
        const uartMatch = /^(?:USART|UART)(\d+)_(?:TX|RX)$/.exec(peripheral);
        if (uartMatch) {
            index = Number(uartMatch[1]);
        }
    }
    return { peripheral, index };
}

const PAD_RE = /^[A-Z]\d{2}$/i;
const PERIPHERAL_NAME_RE = /^[A-Z][A-Z0-9_]*$/i;
const DIGITS_RE = /^\d+$/;

// "PAD: NAME INDEX" (`resource show`). Split on the first ":" with indexOf
// rather than regex backtracking against `\s*:\s*`.
function parseClassicResourceLine(line: string): ResourceEntry | null {
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
        return null;
    }
    const head = line.slice(0, colonIdx).trim();
    if (!PAD_RE.test(head)) {
        return null;
    }
    const body = parsePeripheralBody(line.slice(colonIdx + 1).trim());
    if (!body) {
        return null;
    }
    return { pad: head.toUpperCase(), ...body };
}

// "resource NAME INDEX PAD" (`resource`, `dump`, `diff`). A "NONE" pad is an
// unassigned resource and is skipped.
function parseDumpResourceLine(line: string): ResourceEntry | null {
    if (!line.toLowerCase().startsWith("resource ")) {
        return null;
    }
    const tokens = line.split(/\s+/);
    if (
        tokens.length !== 4 ||
        !PERIPHERAL_NAME_RE.test(tokens[1]) ||
        !DIGITS_RE.test(tokens[2]) ||
        !(tokens[3].toUpperCase() === "NONE" || PAD_RE.test(tokens[3]))
    ) {
        return null;
    }
    const pad = tokens[3].toUpperCase();
    if (pad === "NONE") {
        return null;
    }
    return {
        pad,
        peripheral: tokens[1].toUpperCase(),
        index: Number(tokens[2]),
    };
}

/**
 * Resources from `resource` ("resource MOTOR 1 B07") or `resource show`
 * ("B07: MOTOR 1"). Unassigned resources, headers and comments are skipped.
 */
export function parseResourceShow(input: CliOutput): ResourceEntry[] {
    const out: ResourceEntry[] = [];
    for (const rawLine of toLines(input)) {
        const line = rawLine.trim();
        if (!line) {
            continue;
        }
        const entry = parseClassicResourceLine(line) ?? parseDumpResourceLine(line);
        if (entry) {
            out.push(entry);
        }
    }
    return out;
}

/**
 * Each pad's configured timer from the `timer` dump: the AF from
 * "timer B07 AF2", timer and channel from the "# pin B07: TIM4 CH2 (AF2)"
 * comment under it (null when there is none).
 */
export function parseTimerDump(input: CliOutput): TimerDumpEntry[] {
    const out: TimerDumpEntry[] = [];
    for (const line of toLines(input)) {
        const ti = /^\s*timer\s+(\S+)\s+AF(\d+)/i.exec(line);
        const last = out.at(-1);
        if (ti) {
            out.push({ pad: ti[1].toUpperCase(), af: Number(ti[2]), timer: null, channel: null });
        } else if (last) {
            readPinComment(last, line);
        }
    }
    return out;
}

// Fill `entry`'s timer and channel from its "# pin B07: TIM4 CH2 (AF2)" line.
function readPinComment(entry: TimerDumpEntry, line: string) {
    const pm = /^\s*#\s*pin\s+(\S+)\s*:\s*TIM(\d+)\s+CH(\d+)(N?)/i.exec(line);
    if (pm?.[1].toUpperCase() !== entry.pad) {
        return;
    }
    entry.timer = Number(pm[2]);
    entry.channel = Number(pm[3]);
    if (pm[4]) {
        entry.complementary = true;
    }
}

/**
 * Default pins from `diff hardware defaults`, which prints each changed
 * resource with its default as a comment just above it:
 *
 *   #resource MOTOR 3 B04
 *   resource MOTOR 3 NONE
 *
 * Resources not listed are still on their default.
 * @returns "MOTOR 3" -> "B04" (or "NONE")
 */
export function parseResourceDefaults(input: CliOutput): Map<string, string> {
    const defaults = new Map<string, string>();
    for (const line of toLines(input)) {
        const m = /^\s*#\s*resource\s+([A-Z][A-Z0-9_]*)\s+(\d+)\s+(NONE|[A-Z]\d{2})\s*$/i.exec(line);
        if (m) {
            defaults.set(`${m[1].toUpperCase()} ${Number(m[2])}`, m[3].toUpperCase());
        }
    }
    return defaults;
}

/**
 * Every timer a pad can use, from `timer <pad> list` ("# AF3: TIM8 CH1N").
 * A trailing "N" marks a complementary channel.
 */
export function parseTimerOptions(input: CliOutput): TimerOption[] {
    const out: TimerOption[] = [];
    for (const line of toLines(input)) {
        const m = /^\s*#\s*AF(\d+):\s*TIM(\d+)\s+CH(\d+)(N?)\s*$/i.exec(line);
        if (!m) {
            continue;
        }
        out.push({
            af: Number(m[1]),
            timer: Number(m[2]),
            channel: Number(m[3]),
            complementary: m[4].toUpperCase() === "N",
        });
    }
    return out;
}

/**
 * Default timer AFs from `diff hardware defaults` ("#timer A02 AF1" above a
 * changed `timer` line). Pads not listed are on their default.
 * @returns pad -> AF
 */
export function parseTimerDefaults(input: CliOutput): Map<string, number> {
    const defaults = new Map<string, number>();
    for (const line of toLines(input)) {
        const m = /^\s*#\s*timer\s+([A-Z]\d{2})\s+AF(\d+)\s*$/i.exec(line);
        if (m) {
            defaults.set(m[1].toUpperCase(), Number(m[2]));
        }
    }
    return defaults;
}

/**
 * Default DMA options from `diff hardware defaults` ("#dma pin A02 0" above
 * a changed `dma pin` line). Pads not listed are on their default.
 * @returns pad -> option number or "NONE"
 */
export function parseDmaPinDefaults(input: CliOutput): Map<string, string> {
    const defaults = new Map<string, string>();
    for (const line of toLines(input)) {
        const m = /^\s*#\s*dma\s+pin\s+([A-Z]\d{2})\s+(\d+|NONE)\s*$/i.exec(line);
        if (m) {
            defaults.set(m[1].toUpperCase(), m[2].toUpperCase());
        }
    }
    return defaults;
}

/**
 * Current DMA option of each timer pin from `dma` ("dma pin B00 0"); pins
 * without one are left out.
 * @returns pad -> option number
 */
export function parseDmaPins(input: CliOutput): Map<string, string> {
    const pins = new Map<string, string>();
    for (const line of toLines(input)) {
        const m = /^\s*dma\s+pin\s+([A-Z]\d{2})\s+(\d+)\s*$/i.exec(line);
        if (m) {
            pins.set(m[1].toUpperCase(), m[2]);
        }
    }
    return pins;
}
