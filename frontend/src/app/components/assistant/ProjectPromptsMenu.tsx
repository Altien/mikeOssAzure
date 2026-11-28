"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ArrowDown, ArrowUp, BookOpen, ClipboardList, FileUp, Pencil, Plus, Scale, Trash2 } from "lucide-react";
import type { ProjectPrompt, ProjectPromptInput } from "@mike/contracts";
import { UserVisibleError } from "@mike/client";
import {
    GlassIconButtonUI,
    LIQUID_GLASS_HOVER_CLASS,
    PillButtonUI,
    pillButtonUIClassName,
} from "@mike/ui";
import { ModalTextarea } from "../modals/ModalTextarea";
import { FieldLabel, FormTextInput } from "../ui/form-field";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import {
    createProjectPrompt,
    deleteProjectPrompt,
    importProjectPromptTask,
    listProjectPrompts,
    listPromptRubrics,
    reorderProjectPrompts,
    updateProjectPrompt,
} from "@/app/lib/mikeApi";
import { notifyError } from "@/app/lib/userFacingError";
import { RubricEditor } from "../judgements/RubricEditor";
import { PromptJudgementResults } from "../judgements/PromptJudgementResults";
import { notifyProjectJudgementsChanged } from "../judgements/projectJudgementEligibility";

type Panel =
    | { kind: "list" }
    | { kind: "edit"; prompt?: ProjectPrompt }
    | { kind: "delete"; prompt: ProjectPrompt };

export function ProjectPromptsMenu({
    projectId,
    onInsert,
    onDelete,
}: {
    projectId: string;
    onInsert?: (prompt: ProjectPrompt) => void;
    onDelete: (promptId: string) => void;
}) {
    const [open, setOpen] = useState(false);
    const [panel, setPanel] = useState<Panel>({ kind: "list" });
    const [prompts, setPrompts] = useState<ProjectPrompt[] | null>(null);
    const [loadFailed, setLoadFailed] = useState(false);
    const [loadAttempt, setLoadAttempt] = useState(0);
    const [busy, setBusy] = useState(false);
    const [rubricPromptIds, setRubricPromptIds] = useState<Set<string>>(new Set());
    const [dialog, setDialog] = useState<{ kind: "rubric" | "results"; prompt: ProjectPrompt } | null>(null);
    const addButton = useRef<HTMLButtonElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const importInput = useRef<HTMLInputElement>(null);
    const skipTriggerFocus = useRef(false);
    const mounted = useRef(false);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    useEffect(() => {
        if (!open) return;
        const controller = new AbortController();
        void listProjectPrompts(projectId, controller.signal).then(
            (loaded) => {
                if (!controller.signal.aborted) setPrompts(loaded);
            },
            () => {
                if (!controller.signal.aborted) setLoadFailed(true);
            },
        );
        return () => controller.abort();
    }, [open, projectId, loadAttempt]);

    useEffect(() => {
        if (!open) return;
        const controller = new AbortController();
        void listPromptRubrics(projectId, controller.signal).then(
            (rubrics) => {
                if (!controller.signal.aborted) {
                    setRubricPromptIds((current) => new Set([...current, ...rubrics.map(({ promptId }) => promptId)]));
                }
            },
            (error) => {
                if (!controller.signal.aborted) notifyError(error, { action: "load the prompt rubrics" });
            },
        );
        return () => controller.abort();
    }, [open, projectId, loadAttempt]);

    const closeDialog = () => {
        setDialog(null);
        requestAnimationFrame(() => trigger.current?.focus());
    };

    const openDialog = (kind: "rubric" | "results", prompt: ProjectPrompt) => {
        skipTriggerFocus.current = true;
        setOpen(false);
        setDialog({ kind, prompt });
    };

    const returnToList = () => {
        setPanel({ kind: "list" });
        requestAnimationFrame(() => addButton.current?.focus());
    };

    const reload = () => {
        setPrompts(null);
        setLoadFailed(false);
        setLoadAttempt((attempt) => attempt + 1);
    };

    const mutate = async (
        action: string,
        request: () => Promise<ProjectPrompt[]>,
        options?: { returnToList?: boolean; refreshOnFailure?: boolean },
    ) => {
        setBusy(true);
        try {
            const updated = await request();
            if (!mounted.current) return;
            setPrompts(updated);
            if (options?.returnToList) returnToList();
        } catch (error) {
            if (!mounted.current) return;
            notifyError(error, { action });
            if (options?.refreshOnFailure) reload();
        } finally {
            if (mounted.current) setBusy(false);
        }
    };

    const move = (index: number, delta: number) => {
        if (!prompts) return;
        const ids = prompts.map(({ id }) => id);
        [ids[index], ids[index + delta]] = [ids[index + delta], ids[index]];
        void mutate("reorder prompts", () => reorderProjectPrompts(projectId, ids), {
            refreshOnFailure: true,
        });
    };

    const save = (input: ProjectPromptInput) => {
        if (!prompts || panel.kind !== "edit") return;
        const editing = panel.prompt;
        void mutate(editing ? "save the prompt" : "add the prompt", async () => {
            if (!editing) return [...prompts, await createProjectPrompt(projectId, input)];
            const updated = await updateProjectPrompt(projectId, editing.id, input);
            return prompts.map((prompt) => prompt.id === updated.id ? updated : prompt);
        }, { returnToList: true });
    };

    const importTask = (file: File) => {
        if (!prompts) return;
        void mutate("import the task", async () => {
            const source = await file.text();
            let task: unknown;
            try {
                task = JSON.parse(source);
            } catch {
                throw new UserVisibleError("Choose a valid JSON task file.", { kind: "validation" });
            }
            if (!mounted.current) return prompts;
            const { prompt } = await importProjectPromptTask(projectId, task);
            if (mounted.current) setRubricPromptIds((current) => new Set([...current, prompt.id]));
            return [...prompts, prompt];
        }, { returnToList: true });
    };

    return (
        <Popover
            open={open}
            onOpenChange={(next) => {
                if (busy) return;
                if (next) {
                    setLoadFailed(false);
                    setPrompts(null);
                    setRubricPromptIds(new Set());
                    setPanel({ kind: "list" });
                }
                setOpen(next);
            }}
        >
            <PopoverTrigger asChild>
                <button
                    ref={trigger}
                    type="button"
                    className={`flex h-7.5 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-gray-600 ${LIQUID_GLASS_HOVER_CLASS}`}
                >
                    <BookOpen aria-hidden="true" className="h-4 w-4 shrink-0" />
                    Prompts
                </button>
            </PopoverTrigger>
            <input
                ref={importInput}
                type="file"
                hidden
                accept=".json,application/json"
                aria-label="Import task JSON"
                onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (file) importTask(file);
                }}
            />
            <PopoverContent
                aria-label="Project prompts"
                aria-busy={busy || (!prompts && !loadFailed)}
                side="top"
                align="start"
                sideOffset={8}
                collisionPadding={12}
                className="w-96 max-w-[var(--radix-popover-content-available-width)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto"
                onCloseAutoFocus={(event) => {
                    if (skipTriggerFocus.current) event.preventDefault();
                    skipTriggerFocus.current = false;
                }}
            >
                {loadFailed && (
                    <div className="flex items-center justify-between gap-3 text-sm">
                        <p role="status">Prompts could not be loaded.</p>
                        <PillButtonUI tone="white" size="sm" onClick={reload}>
                            Try again
                        </PillButtonUI>
                    </div>
                )}
                {!prompts && !loadFailed && <p role="status" className="text-sm">Loading prompts…</p>}
                {prompts && panel.kind === "list" && (
                    <>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <h2 className="text-sm font-medium text-gray-950">Project prompts</h2>
                            <div className="flex flex-wrap items-center gap-1.5">
                                <PillButtonUI tone="white" size="sm" disabled={busy} onClick={() => importInput.current?.click()}>
                                    <FileUp aria-hidden="true" className="h-3.5 w-3.5" /> Import task
                                </PillButtonUI>
                                <button
                                    ref={addButton}
                                    type="button"
                                    className={pillButtonUIClassName({ tone: "white", size: "sm" })}
                                    disabled={busy}
                                    onClick={() => setPanel({ kind: "edit" })}
                                >
                                    <Plus aria-hidden="true" className="h-3.5 w-3.5" />
                                    Add prompt
                                </button>
                            </div>
                        </div>
                        {prompts.length === 0 && <p className="mt-3 text-sm">No prompts yet.</p>}
                        <ol className="mt-2 space-y-1">
                            {prompts.map((prompt, index) => (
                                <li key={prompt.id} className="flex items-center gap-1">
                                    {onInsert ? (
                                        <button
                                            type="button"
                                            className={`min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-left text-sm ${LIQUID_GLASS_HOVER_CLASS}`}
                                            title={prompt.title}
                                            disabled={busy}
                                            onClick={() => {
                                                skipTriggerFocus.current = true;
                                                setOpen(false);
                                                onInsert(prompt);
                                            }}
                                        >
                                            {prompt.title}
                                        </button>
                                    ) : (
                                        <span className="min-w-0 flex-1 truncate px-2 text-sm" title={prompt.title}>
                                            {prompt.title}
                                        </span>
                                    )}
                                    <GlassIconButtonUI
                                        aria-label={`Move ${prompt.title} up`}
                                        className="disabled:opacity-50"
                                        disabled={busy || index === 0}
                                        onClick={() => move(index, -1)}
                                    >
                                        <ArrowUp aria-hidden="true" className="h-3.5 w-3.5" />
                                    </GlassIconButtonUI>
                                    <GlassIconButtonUI
                                        aria-label={`Move ${prompt.title} down`}
                                        className="disabled:opacity-50"
                                        disabled={busy || index === prompts.length - 1}
                                        onClick={() => move(index, 1)}
                                    >
                                        <ArrowDown aria-hidden="true" className="h-3.5 w-3.5" />
                                    </GlassIconButtonUI>
                                    <GlassIconButtonUI
                                        aria-label={`Edit ${prompt.title}`}
                                        disabled={busy}
                                        onClick={() => setPanel({ kind: "edit", prompt })}
                                    >
                                        <Pencil aria-hidden="true" className="h-3.5 w-3.5" />
                                    </GlassIconButtonUI>
                                    <GlassIconButtonUI
                                        aria-label={`Edit rubric for ${prompt.title}`}
                                        disabled={busy}
                                        onClick={() => openDialog("rubric", prompt)}
                                    >
                                        <ClipboardList aria-hidden="true" className="h-3.5 w-3.5" />
                                    </GlassIconButtonUI>
                                    {rubricPromptIds.has(prompt.id) && (
                                        <GlassIconButtonUI
                                            aria-label={`Results for ${prompt.title}`}
                                            title="Results"
                                            disabled={busy}
                                            onClick={() => openDialog("results", prompt)}
                                        >
                                            <Scale aria-hidden="true" className="h-3.5 w-3.5" />
                                        </GlassIconButtonUI>
                                    )}
                                    <GlassIconButtonUI
                                        aria-label={`Delete ${prompt.title}`}
                                        disabled={busy}
                                        onClick={() => setPanel({ kind: "delete", prompt })}
                                    >
                                        <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
                                    </GlassIconButtonUI>
                                </li>
                            ))}
                        </ol>
                    </>
                )}
                {panel.kind === "edit" && (
                    <PromptEditor prompt={panel.prompt} busy={busy} onCancel={returnToList} onSave={save} />
                )}
                {prompts && panel.kind === "delete" && (
                    <div className="space-y-3">
                        <h2 className="text-sm font-medium text-gray-950">Delete prompt?</h2>
                        <p className="break-words text-sm">{panel.prompt.title}</p>
                        <div className="flex justify-end gap-2">
                            <PillButtonUI autoFocus tone="white" size="sm" disabled={busy} onClick={returnToList}>
                                Cancel
                            </PillButtonUI>
                            <PillButtonUI
                                tone="danger"
                                size="sm"
                                loading={busy}
                                onClick={() => void mutate("delete the prompt", async () => {
                                    await deleteProjectPrompt(projectId, panel.prompt.id);
                                    if (mounted.current) onDelete(panel.prompt.id);
                                    return prompts.filter(({ id }) => id !== panel.prompt.id);
                                }, { returnToList: true })}
                            >
                                Delete prompt
                            </PillButtonUI>
                        </div>
                    </div>
                )}
            </PopoverContent>
            {dialog?.kind === "rubric" && (
                <RubricEditor
                    projectId={projectId}
                    promptId={dialog.prompt.id}
                    promptTitle={dialog.prompt.title}
                    onClose={closeDialog}
                    onSaved={() => {
                        notifyProjectJudgementsChanged(projectId);
                        closeDialog();
                    }}
                />
            )}
            {dialog?.kind === "results" && (
                <PromptJudgementResults
                    projectId={projectId}
                    promptId={dialog.prompt.id}
                    promptTitle={dialog.prompt.title}
                    onClose={closeDialog}
                    onChanged={() => notifyProjectJudgementsChanged(projectId)}
                />
            )}
        </Popover>
    );
}

function PromptEditor({ prompt, busy, onCancel, onSave }: {
    prompt?: ProjectPrompt;
    busy: boolean;
    onCancel: () => void;
    onSave: (input: ProjectPromptInput) => void;
}) {
    const id = useId();
    const [title, setTitle] = useState(prompt?.title ?? "");
    const [body, setBody] = useState(prompt?.body ?? "");
    const canSave = !busy && !!title.trim() && !!body.trim();
    return (
        <form
            className="space-y-3"
            onSubmit={(event) => {
                event.preventDefault();
                if (canSave) onSave({ title: title.trim(), body });
            }}
        >
            <h2 className="text-sm font-medium text-gray-950">{prompt ? "Edit prompt" : "Add prompt"}</h2>
            <div>
                <FieldLabel htmlFor={`${id}-title`}>Title</FieldLabel>
                <FormTextInput
                    id={`${id}-title`}
                    autoFocus
                    required
                    maxLength={200}
                    value={title}
                    disabled={busy}
                    onChange={(event) => setTitle(event.target.value)}
                />
            </div>
            <div>
                <FieldLabel htmlFor={`${id}-body`}>Prompt text</FieldLabel>
                <ModalTextarea
                    id={`${id}-body`}
                    required
                    maxLength={100_000}
                    value={body}
                    disabled={busy}
                    onChange={(event) => setBody(event.target.value)}
                />
            </div>
            <div className="flex justify-end gap-2">
                <PillButtonUI tone="white" size="sm" disabled={busy} onClick={onCancel}>
                    Cancel
                </PillButtonUI>
                <PillButtonUI type="submit" tone="black" size="sm" loading={busy} disabled={!canSave}>
                    Save prompt
                </PillButtonUI>
            </div>
        </form>
    );
}
