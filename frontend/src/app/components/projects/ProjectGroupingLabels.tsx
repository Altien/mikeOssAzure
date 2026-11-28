"use client";

import { useId, useState } from "react";
import { X } from "lucide-react";
import type { ProjectLabel } from "@mike/contracts";
import { PillButtonUI } from "@mike/ui";
import { PROJECT_LABEL_DIMENSIONS, PROJECT_LABEL_DIMENSION_KEYS, type ProjectLabelDimension } from "@/app/lib/projectLabelDimensions";
import { TableFilters } from "../shared/TablePrimitive";
import { FieldLabel, FormTextInput } from "../ui/form-field";
import { OptionPill } from "../ui/option-pill";

export { PROJECT_LABEL_DIMENSIONS, PROJECT_LABEL_DIMENSION_KEYS, type ProjectLabelDimension } from "@/app/lib/projectLabelDimensions";

const MAX_LABELS = 100;
const MAX_LABEL_LENGTH = 120;

type ProjectLabelRow = {
    practice?: string | null;
    labels?: readonly ProjectLabel[];
};

export function projectLabelValues(row: ProjectLabelRow, dimension: ProjectLabelDimension): string[] {
    const values = new Set<string>();
    if (dimension === "practice_area" && row.practice) values.add(row.practice);
    for (const label of row.labels ?? []) {
        if (label.dimension === dimension) values.add(label.value);
    }
    return [...values];
}

type ProjectLabelFilterProps = {
    dimension: ProjectLabelDimension;
    value: string | null;
    onChange: (next: string | null) => void;
} & (
    | { values: readonly string[]; rows?: never }
    | { rows: readonly ProjectLabelRow[]; values?: never }
);

export function ProjectLabelFilter({ dimension, value, onChange, values, rows }: ProjectLabelFilterProps) {
    const { name, allLabel } = PROJECT_LABEL_DIMENSIONS[dimension];
    const choices = values ?? [...new Set(rows.flatMap((row) => projectLabelValues(row, dimension)))].sort((a, b) => a.localeCompare(b));
    const available = value && !choices.includes(value) ? [...choices, value] : choices;
    return (
        <TableFilters
            label={`Filter by ${name.toLowerCase()}`}
            value={value}
            allLabel={allLabel}
            options={available.map((choice) => ({ value: choice, label: choice }))}
            onChange={onChange}
            contentClassName="max-h-72 overflow-y-auto"
        />
    );
}

export function ProjectLabelFields({ labels, legacyPractice, onChange, readOnly, saving }: {
    labels: ProjectLabel[];
    legacyPractice?: string | null;
    onChange: (labels: ProjectLabel[]) => void;
    readOnly: boolean;
    saving: boolean;
}) {
    return (
        <fieldset className="flex min-w-0 flex-col gap-3">
            <legend className="mb-2 text-sm font-medium text-gray-700">Grouping labels</legend>
            {legacyPractice && (
                <div>
                    <FieldLabel as="p">Legacy practice</FieldLabel>
                    <p className="text-sm text-gray-700">{legacyPractice}</p>
                </div>
            )}
            {PROJECT_LABEL_DIMENSION_KEYS.map((dimension) => (
                <ProjectLabelField
                    key={dimension}
                    dimension={dimension}
                    labels={labels}
                    onChange={onChange}
                    readOnly={readOnly}
                    saving={saving}
                />
            ))}
            {!readOnly && labels.length >= MAX_LABELS && (
                <p role="status" className="text-xs text-gray-600">This project has reached the limit of 100 grouping labels.</p>
            )}
        </fieldset>
    );
}

function ProjectLabelField({ dimension, labels, onChange, readOnly, saving }: {
    dimension: ProjectLabelDimension;
    labels: ProjectLabel[];
    onChange: (labels: ProjectLabel[]) => void;
    readOnly: boolean;
    saving: boolean;
}) {
    const id = useId();
    const [draft, setDraft] = useState("");
    const { name } = PROJECT_LABEL_DIMENSIONS[dimension];
    const values = projectLabelValues({ labels }, dimension);
    const value = draft.trim();
    const canAdd = !readOnly && !saving && !!value && labels.length < MAX_LABELS
        && !values.some((entry) => entry.toLowerCase() === value.toLowerCase());
    const add = () => {
        if (!canAdd) return;
        onChange([...labels, { dimension, value }]);
        setDraft("");
    };

    return (
        <div className="min-w-0">
            {readOnly ? (
                <FieldLabel as="p">{name}</FieldLabel>
            ) : (
                <>
                    <FieldLabel htmlFor={id}>{name}</FieldLabel>
                    <div className="flex items-center gap-2">
                        <FormTextInput
                            id={id}
                            className="min-w-0"
                            value={draft}
                            onChange={(event) => setDraft(event.target.value)}
                            maxLength={MAX_LABEL_LENGTH}
                            disabled={saving || labels.length >= MAX_LABELS}
                            onKeyDown={(event) => {
                                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                                event.preventDefault();
                                add();
                            }}
                        />
                        <PillButtonUI tone="white" size="sm" aria-label={`Add ${name.toLowerCase()} label`} onClick={add} disabled={!canAdd}>
                            Add
                        </PillButtonUI>
                    </div>
                </>
            )}
            {readOnly && <p className="text-sm text-gray-700">{values.join(", ") || "—"}</p>}
            {!readOnly && values.length > 0 && (
                <ul className="mt-2 flex flex-wrap gap-1.5">
                    {values.map((entry) => (
                        <li key={entry} className="min-w-0">
                            <OptionPill
                                aria-label={`${entry}, remove ${name.toLowerCase()} label`}
                                disabled={saving}
                                onClick={() => onChange(labels.filter((label) => label.dimension !== dimension || label.value !== entry))}
                            >
                                <span className="break-all">{entry}</span>
                                <X className="h-3 w-3 shrink-0" aria-hidden="true" />
                            </OptionPill>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}
