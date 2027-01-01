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

import { computed, ref, shallowRef } from "vue";
import MSP from "@/js/msp";
import MSPCodes from "@/js/msp/MSPCodes";
import { isMspCancelled } from "@/js/msp/mspErrors";
import {
    findCliError,
    isMspCliSupported,
    saveAndReconnect,
    send,
    type SendOptions,
} from "@/composables/useMspCliSession";
import {
    parseDmaPinDefaults,
    parseDmaPins,
    parseResourceDefaults,
    parseResourceShow,
    parseTimerDefaults,
    parseTimerDump,
    parseTimerOptions,
    type TimerOption,
} from "@/js/utils/resourceCli";
import {
    buildPadDefaults,
    buildPinModel,
    initialPinState,
    pinChangeLines,
    type PinState,
} from "@/js/utils/pinAssignment";

async function command(line: string, options?: SendOptions) {
    const reply = await send(line, options);
    const error = findCliError(reply);
    if (error) {
        throw new Error(`${line}: ${error}`);
    }
    return reply;
}

async function readPins() {
    await MSP.promise(MSPCodes.MSP_MOTOR_CONFIG);
    // Plain resource also lists configured outputs that the current mixer does not run.
    const resources = parseResourceShow(await command("resource"));
    const timers = parseTimerDump(await command("timer"));
    if (!resources.length || !timers.length) {
        throw new Error("Missing resource or timer data");
    }
    const currentDma = parseDmaPins(await command("dma"));
    const diff = await command("diff hardware defaults", { timeoutMs: 10000 });
    const options = new Map<string, TimerOption[]>();
    for (const { pad } of timers) {
        options.set(pad, parseTimerOptions(await command(`timer ${pad} list`))); // NOSONAR: commands run one at a time, in order
    }
    const model = buildPinModel(resources, timers, options, {
        timerAfs: parseTimerDefaults(diff),
        dmaPins: parseDmaPinDefaults(diff),
        currentDma,
    });
    return { ...model, padDefaults: buildPadDefaults(resources, parseResourceDefaults(diff)) };
}

export function useServoPins() {
    const pinModel = shallowRef<Awaited<ReturnType<typeof readPins>>>();
    const pinState = shallowRef<PinState>({ assignments: new Map(), afs: new Map() });
    const pinsUnavailable = ref(false);
    const pinWriteFailed = ref(false);

    async function loadPins() {
        if (!isMspCliSupported()) {
            pinsUnavailable.value = true;
            return;
        }
        try {
            const model = await readPins();
            pinState.value = initialPinState(model);
            pinModel.value = model;
        } catch (error) {
            if (!isMspCancelled(error)) {
                console.error("Failed to read motor and servo pins", error);
                pinsUnavailable.value = true;
            }
        }
    }

    // Capture the plan before the first MSP write. A CLI save stores the servo edits too.
    const savePins = computed(() => {
        const model = pinModel.value;
        if (!model) return;
        const lines = pinChangeLines(model, pinState.value);
        if (!lines.length) return;
        return async () => {
            try {
                for (const line of lines) {
                    await command(line); // NOSONAR: release all changed outputs before assigning them
                }
                const result = await saveAndReconnect();
                if (!result.ok) throw result.error;
                pinModel.value = undefined;
            } catch (error) {
                // Earlier commands can remain in RAM. Do not persist a partial change on the next Save.
                pinWriteFailed.value = true;
                throw error;
            }
        };
    });
    const pinsDirty = computed(() => !!savePins.value);
    return { pinModel, pinState, pinsDirty, pinsUnavailable, pinWriteFailed, loadPins, savePins };
}
