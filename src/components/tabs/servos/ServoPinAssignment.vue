<!--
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
-->
<template>
    <UiBox :title="$t('servosPinsTitle')" type="neutral" collapsible>
        <p class="text-sm text-muted mb-3">{{ $t("servosPinsDesc") }}</p>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div v-for="group in pinGroups" :key="group.kind">
                <h4 class="text-sm font-bold mb-2">{{ group.title }}</h4>
                <div
                    class="grid items-center gap-x-2 gap-y-1"
                    style="grid-template-columns: max-content minmax(0, 1fr)"
                >
                    <template v-for="key in group.keys" :key="key">
                        <div class="text-sm py-1 whitespace-nowrap">{{ pinOwnerLabel(key) }}</div>
                        <USelect
                            :model-value="currentPinValue(model, state, key)"
                            :items="pinItems(key)"
                            size="xs"
                            class="w-full"
                            :ui="{ value: pinRowConflict(key) ? 'text-error' : undefined }"
                            :disabled="isSaving"
                            :aria-label="pinOwnerLabel(key)"
                            @update:model-value="(value: string) => (state = selectPin(model, state, key, value))"
                        />
                        <div
                            v-if="pinRowConflict(key)"
                            class="col-start-2 -mt-0.5 mb-1 flex items-center gap-1 text-xs text-error"
                        >
                            <UIcon name="i-lucide-triangle-alert" class="size-3.5 shrink-0" />
                            <span>{{ pinConflictText(pinRowConflict(key)) }}</span>
                        </div>
                    </template>
                </div>
            </div>
        </div>
        <p v-if="pinsDirty" class="text-xs text-warning mt-3">{{ $t("servosPinsRebootNote") }}</p>
    </UiBox>
</template>
<script setup lang="ts">
import { computed } from "vue";
import { useTranslation } from "i18next-vue";
import UiBox from "@/components/elements/UiBox.vue";
import { isExpertModeEnabled } from "@/js/utils/isExpertModeEnabled";
import {
    PIN_NONE,
    currentPinValue,
    parsePinKey,
    pinOptions,
    rowPinConflict,
    selectPin,
    type PinConflict,
    type PinState,
    type PinModel,
} from "@/js/utils/pinAssignment";

const props = defineProps<{
    model: PinModel & { padDefaults: Map<string, string> };
    motorCount: number;
    drivenServos: number;
    isSaving: boolean;
    pinsDirty: boolean;
}>();
const state = defineModel<PinState>({ required: true });
const { t } = useTranslation();

function highestIndex(kind: string) {
    let highest = 0;
    for (const key of props.model.assignments.keys()) {
        const parsed = parsePinKey(key);
        if (parsed.kind === kind) {
            highest = Math.max(highest, parsed.index);
        }
    }
    return highest;
}

function pinKeys(kind: string, count: number) {
    return Array.from({ length: count }, (_, i) => `${kind} ${i + 1}`);
}

// Motors the mixer runs; servo outputs the mixer drives, plus any servo
// that already has a pin.
const pinGroups = computed(() => {
    const motors = props.motorCount || highestIndex("MOTOR");
    const servos = Math.max(props.drivenServos, highestIndex("SERVO"));
    return [
        { kind: "MOTOR", title: t("servosPinsMotors"), keys: pinKeys("MOTOR", motors) },
        { kind: "SERVO", title: t("servosPinsServos"), keys: pinKeys("SERVO", servos) },
    ].filter((group) => group.keys.length > 0);
});

function pinOwnerLabel(key: string) {
    const { kind, index } = parsePinKey(key);
    return t(kind === "MOTOR" ? "servosPinMotor" : "servosMixerOutputServo", { index });
}

function padDefaultLabel(pad: string) {
    const owner = props.model.padDefaults.get(pad);
    if (!owner) {
        return null;
    }
    const { kind } = parsePinKey(owner);
    return kind === "MOTOR" || kind === "SERVO" ? pinOwnerLabel(owner) : kind;
}

function pinConflictText(conflict: PinConflict | null) {
    if (!conflict) {
        return "";
    }
    const name = pinOwnerLabel(conflict.with);
    const pad = conflict.withPad;
    return conflict.hard
        ? t("servosPinChannelConflict", { timer: conflict.timer, channel: conflict.channel, name, pad })
        : t("servosPinTimerShare", { timer: conflict.timer, name, pad });
}

// "TIM4 CH2", "TIM8 CH3N"
function timerLabel(timer: { timer: number; channel: number; complementary?: boolean } | null) {
    if (!timer) {
        return null;
    }
    const suffix = timer.complementary ? "N" : "";
    return `TIM${timer.timer} CH${timer.channel}${suffix}`;
}

function pinItems(key: string) {
    const model = props.model;
    const options = pinOptions({
        model,
        state: state.value,
        key,
        motorCount: props.motorCount,
        expertMode: isExpertModeEnabled(),
    });
    return options.map((option) => {
        if (option.value === PIN_NONE) {
            return { value: PIN_NONE, label: t("servosPinNone") };
        }
        const channel = timerLabel(option.timer);
        const parts = [channel ? `${option.pad} (${channel})` : (option.pad ?? option.value)];
        const defaultLabel = option.pad ? padDefaultLabel(option.pad) : null;
        if (defaultLabel) {
            parts.push(defaultLabel);
        }
        if (option.alt) {
            parts.push(t("servosPinAltTimer"));
        }
        if (option.noTimer) {
            parts.push(t("servosPinNoTimer"));
        }
        if (option.owner) {
            parts.push(t("servosPinMovesFrom", { name: pinOwnerLabel(option.owner) }));
        }
        if (option.conflict) {
            parts.push(pinConflictText(option.conflict));
        }
        return { value: option.value, label: parts.join(" - ") };
    });
}

function pinRowConflict(key: string) {
    const model = props.model;
    return rowPinConflict({ model, state: state.value, key, motorCount: props.motorCount });
}
</script>
