"use client";

import { useEffect, useId, useState } from "react";
import { modelDisplayName, mergeConfiguredModelOptions, SETTINGS_MODELS } from "@mike/client";
import { GlassCardUI, PillButtonUI } from "@mike/ui";
import { useOptionalAuth } from "@/app/contexts/AuthContext";
import { useConfig } from "@/app/contexts/ConfigContext";
import { useConfiguredModels } from "@/app/hooks/useConfiguredModels";
import { getJudgeSettings, MikeApiError, updateJudgeSettings, type JudgeSettings } from "@/app/lib/mikeApi";
import { notifyError } from "@/app/lib/userFacingError";
import { SettingsHeading } from "./SettingsHeading";
import { SettingsRow } from "./SettingsRow";
import { SettingsDescription, SettingsLabel } from "./SettingsText";
import { SETTINGS_CONTROL_CLASS } from "./SettingsTextInput";

export function JudgeModelSettings() {
    const auth = useOptionalAuth();
    const { tenancyMode } = useConfig();
    const userId = auth?.user?.id;
    if (!userId || !auth?.isAuthenticated || tenancyMode === "pooled") return null;
    return <InstallationJudgeModel key={userId} />;
}

function InstallationJudgeModel() {
    const fieldId = useId();
    const configuredModels = useConfiguredModels();
    const [settings, setSettings] = useState<JudgeSettings | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [loadFailed, setLoadFailed] = useState(false);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        const controller = new AbortController();
        getJudgeSettings(controller.signal).then((loaded) => {
            if (!controller.signal.aborted) setSettings(loaded);
        }).catch((error) => {
            // This is installation settings. Other members still use their
            // workspace's model preference page, with no installation setting.
            if (controller.signal.aborted || (error instanceof MikeApiError && error.status === 403)) return;
            setLoadFailed(true);
        });
        return () => controller.abort();
    }, [attempt]);

    const change = async (judgeModel: string | null) => {
        setSaving(true);
        try {
            setSettings(await updateJudgeSettings(judgeModel));
        } catch (error) {
            notifyError(error, { action: "change the judge model" });
        } finally {
            setSaving(false);
        }
    };

    if (!settings && !loadFailed) return null;
    const choices = mergeConfiguredModelOptions(configuredModels, SETTINGS_MODELS);
    const selected = settings?.judgeModel ?? "";
    const hasSelection = selected && choices.some(({ id }) => id === selected);

    return (
        <section aria-labelledby="judge-model-heading" className="space-y-3">
            <SettingsHeading id="judge-model-heading">Rubric judging</SettingsHeading>
            <GlassCardUI>
                {loadFailed ? (
                    <SettingsRow>
                        <p role="status" className="text-sm">The judge model setting could not be loaded.</p>
                        <PillButtonUI tone="white" size="sm" onClick={() => {
                            setLoadFailed(false);
                            setAttempt((current) => current + 1);
                        }}>Try again</PillButtonUI>
                    </SettingsRow>
                ) : settings && (
                    <SettingsRow>
                        <div className="min-w-0 space-y-1">
                            <SettingsLabel>{settings.managed ? "Judge model" : <label htmlFor={fieldId}>Judge model</label>}</SettingsLabel>
                            <SettingsDescription>
                                {settings.managed
                                    ? "This model is managed by the installation."
                                    : "This model judges replies against project rubrics across the installation."}
                            </SettingsDescription>
                        </div>
                        {settings.managed ? (
                            <p className="text-sm text-gray-700">{selected ? modelDisplayName(selected) : "No judge model"}</p>
                        ) : (
                            <select
                                id={fieldId}
                                className={`h-9 max-w-full sm:w-56 ${SETTINGS_CONTROL_CLASS}`}
                                value={selected}
                                disabled={saving}
                                onChange={(event) => void change(event.target.value || null)}
                            >
                                <option value="">No judge model</option>
                                {selected && !hasSelection && <option value={selected}>{modelDisplayName(selected)}</option>}
                                {choices.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                            </select>
                        )}
                    </SettingsRow>
                )}
            </GlassCardUI>
        </section>
    );
}
