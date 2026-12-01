"use client";

import { useEffect, useId, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { GlassIconButtonUI, PillButtonUI } from "@mike/ui";
import type { RubricCriterionInput } from "@mike/contracts";
import { getPromptRubric, updatePromptRubric } from "@/app/lib/mikeApi";
import { notifyError } from "@/app/lib/userFacingError";
import { Modal } from "../modals/Modal";
import { ModalTextarea } from "../modals/ModalTextarea";
import { FieldLabel, FormTextInput } from "../ui/form-field";

type DraftCriterion = RubricCriterionInput & { key: string };

export function RubricEditor({ projectId, promptId, promptTitle, onClose, onSaved }: {
    projectId: string;
    promptId: string;
    promptTitle: string;
    onClose: () => void;
    onSaved: () => void;
}) {
    const fieldId = useId();
    const [loaded, setLoaded] = useState(false);
    const [loadFailed, setLoadFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [baseVersion, setBaseVersion] = useState<number | null>(null);
    const [criteria, setCriteria] = useState<DraftCriterion[]>([]);
    const [editing, setEditing] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [dirty, setDirty] = useState(false);

    useEffect(() => {
        const controller = new AbortController();
        getPromptRubric(projectId, promptId, controller.signal).then((rubric) => {
            if (controller.signal.aborted) return;
            setBaseVersion(rubric?.version ?? null);
            setCriteria(rubric?.criteria.map(({ id, title, passCondition, externalId, deliverables }) => ({
                key: id, title, passCondition, externalId, deliverables,
            })) ?? []);
            setLoaded(true);
        }).catch(() => {
            if (!controller.signal.aborted) setLoadFailed(true);
        });
        return () => controller.abort();
    }, [attempt, projectId, promptId]);

    const add = () => {
        const key = crypto.randomUUID();
        setCriteria((current) => [...current, { key, title: "", passCondition: "" }]);
        setEditing(key);
        setDirty(true);
    };

    const move = (index: number, direction: number) => {
        setDirty(true);
        setCriteria((current) => {
            const reordered = [...current];
            [reordered[index], reordered[index + direction]] = [reordered[index + direction], reordered[index]];
            return reordered;
        });
    };

    const edit = (key: string, changes: Partial<RubricCriterionInput>) => {
        setDirty(true);
        setCriteria((current) => current.map((criterion) => criterion.key === key ? { ...criterion, ...changes } : criterion));
    };

    const canSave = loaded && dirty && criteria.every(({ title, passCondition }) => title.trim() && passCondition.trim());
    const save = async () => {
        if (!canSave || saving) return;
        setSaving(true);
        try {
            await updatePromptRubric(projectId, promptId, {
                baseVersion,
                criteria: criteria.map(({ title, passCondition, externalId, deliverables }) => ({
                    title: title.trim(), passCondition: passCondition.trim(), externalId, deliverables,
                })),
            });
            onSaved();
        } catch (error) {
            notifyError(error, { action: "save the rubric" });
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal
            open
            size="xl"
            onClose={() => { if (!saving) onClose(); }}
            breadcrumbs={["Prompts", promptTitle, "Rubric"]}
            primaryAction={{
                label: saving ? "Saving…" : "Save rubric",
                onClick: () => void save(),
                disabled: !canSave || saving,
            }}
            cancelAction={{ label: "Cancel", onClick: onClose, disabled: saving }}
        >
            {!loaded && !loadFailed && <p role="status" className="text-sm">Loading rubric…</p>}
            {loadFailed && (
                <div className="flex items-center justify-between gap-3 text-sm">
                    <p role="status">The rubric could not be loaded.</p>
                    <PillButtonUI tone="white" size="sm" onClick={() => {
                        setLoadFailed(false);
                        setAttempt((current) => current + 1);
                    }}>Try again</PillButtonUI>
                </div>
            )}
            {loaded && (
                <div data-modal-scroll="vertical" className="min-h-0 flex-1 space-y-4 overflow-y-auto py-1">
                    {criteria.length === 0 && <p className="text-sm text-gray-600">This prompt has no rubric.</p>}
                    <ol className="space-y-2">
                        {criteria.map((criterion, index) => (
                            <li key={criterion.key} className="rounded-xl border border-gray-200 px-3 py-2">
                                <div className="flex items-center gap-2">
                                    <button
                                        type="button"
                                        className="min-w-0 flex-1 truncate rounded-md text-left text-sm font-medium text-gray-900"
                                        onClick={() => setEditing(editing === criterion.key ? null : criterion.key)}
                                        aria-expanded={editing === criterion.key}
                                        aria-controls={`${fieldId}-${criterion.key}`}
                                    >
                                        {criterion.title.trim() || "Untitled criterion"}
                                    </button>
                                    <GlassIconButtonUI
                                        aria-label={`Move criterion ${index + 1} up`}
                                        disabled={saving || index === 0}
                                        className="disabled:opacity-50"
                                        onClick={() => move(index, -1)}
                                    ><ArrowUp aria-hidden="true" className="h-3.5 w-3.5" /></GlassIconButtonUI>
                                    <GlassIconButtonUI
                                        aria-label={`Move criterion ${index + 1} down`}
                                        disabled={saving || index === criteria.length - 1}
                                        className="disabled:opacity-50"
                                        onClick={() => move(index, 1)}
                                    ><ArrowDown aria-hidden="true" className="h-3.5 w-3.5" /></GlassIconButtonUI>
                                    <GlassIconButtonUI
                                        aria-label={`Remove criterion ${index + 1}`}
                                        disabled={saving}
                                        onClick={() => {
                                            setDirty(true);
                                            setCriteria((current) => current.filter(({ key }) => key !== criterion.key));
                                        }}
                                    ><Trash2 aria-hidden="true" className="h-3.5 w-3.5" /></GlassIconButtonUI>
                                </div>
                                {editing === criterion.key && (
                                    <div id={`${fieldId}-${criterion.key}`} className="mt-3 space-y-3">
                                        <FieldLabel htmlFor={`${fieldId}-title`}>Criterion title</FieldLabel>
                                        <FormTextInput
                                            id={`${fieldId}-title`}
                                            autoFocus
                                            maxLength={200}
                                            value={criterion.title}
                                            disabled={saving}
                                            onChange={(event) => edit(criterion.key, { title: event.target.value })}
                                        />
                                        <FieldLabel htmlFor={`${fieldId}-condition`}>Pass condition</FieldLabel>
                                        <ModalTextarea
                                            id={`${fieldId}-condition`}
                                            maxLength={30_000}
                                            value={criterion.passCondition}
                                            disabled={saving}
                                            onChange={(event) => edit(criterion.key, { passCondition: event.target.value })}
                                        />
                                    </div>
                                )}
                            </li>
                        ))}
                    </ol>
                    <PillButtonUI tone="white" size="sm" disabled={saving || criteria.length >= 5_000} onClick={add}>
                        <Plus aria-hidden="true" className="h-3.5 w-3.5" /> Add criterion
                    </PillButtonUI>
                </div>
            )}
        </Modal>
    );
}
