"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BookOpen } from "lucide-react";
import { PillButtonUI } from "@mike/ui";
import type { DemoCatalogueTask, DemoCatalogueTaskPage } from "@mike/contracts";
import { listDemoCatalogueTasks } from "@/app/lib/mikeApi";
import { formatBytes } from "@/app/lib/formatFileSize";
import {
    PROJECT_LABEL_DIMENSIONS,
    PROJECT_LABEL_DIMENSION_KEYS,
    ProjectLabelFilter,
    projectLabelValues,
    type ProjectLabelDimension,
} from "../projects/ProjectGroupingLabels";
import {
    SkeletonLine,
    TableBody,
    TableCell,
    TableEmptyState,
    TableHeaderCell,
    TableHeaderRow,
    TableRow,
    TableScrollArea,
    TableStickyCell,
} from "../shared/TablePrimitive";
import { EmptyState } from "../ui/empty-state";
import { CatalogueTaskPreview } from "./CatalogueTaskPreview";
import { isLargeDataRoom } from "./catalogueTaskSize";

const PAGE_SIZE = 30;
// Example titles are long: the name column takes the spare width, never less than the shared default.
const NAME_COL_W = "min-w-[248px] sm:min-w-[292px] md:min-w-[332px] flex-1";
const NO_FACETS = { practice_area: [], jurisdiction: [], work_type: [] };
const NO_FILTERS: Record<ProjectLabelDimension, string | null> = {
    practice_area: null,
    jurisdiction: null,
    work_type: null,
};

export function CatalogueExamples({ workspace, search }: { workspace: string; search: string }) {
    const router = useRouter();
    const [filters, setFilters] = useState(NO_FILTERS);
    const [pagination, setPagination] = useState({ filterKey: "", offset: 0 });
    const [loaded, setLoaded] = useState<{ requestKey: string; page: DemoCatalogueTaskPage } | null>(null);
    const [failedRequest, setFailedRequest] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [previewTask, setPreviewTask] = useState<DemoCatalogueTask | null>(null);
    const filterKey = JSON.stringify([workspace, search, filters]);
    const offset = pagination.filterKey === filterKey ? pagination.offset : 0;
    const requestKey = JSON.stringify([filterKey, offset, attempt]);
    const page = loaded?.requestKey === requestKey ? loaded.page : null;
    const failed = failedRequest === requestKey;
    const pending = !page && !failed;
    const facets = loaded?.page.facets ?? NO_FACETS;

    useEffect(() => {
        const controller = new AbortController();
        listDemoCatalogueTasks(workspace, { search, ...filters, offset, limit: PAGE_SIZE }, controller.signal)
            .then((result) => {
                if (!controller.signal.aborted) setLoaded({ requestKey, page: result });
            })
            .catch(() => {
                if (!controller.signal.aborted) setFailedRequest(requestKey);
            });
        return () => controller.abort();
    }, [filters, offset, requestKey, search, workspace]);

    return (
        <>
            <TableScrollArea header={
                <TableHeaderRow>
                    <TableStickyCell header widthClassName={NAME_COL_W}>Name</TableStickyCell>
                    <TableHeaderCell className="ml-auto w-36">Creator</TableHeaderCell>
                    {PROJECT_LABEL_DIMENSION_KEYS.map((dimension) => (
                        <TableHeaderCell key={dimension} className="w-36 gap-1">
                            <span>{PROJECT_LABEL_DIMENSIONS[dimension].name}</span>
                            <ProjectLabelFilter
                                dimension={dimension}
                                value={filters[dimension]}
                                values={facets[dimension]}
                                onChange={(value) => setFilters((current) => ({ ...current, [dimension]: value }))}
                            />
                        </TableHeaderCell>
                    ))}
                    <TableHeaderCell className="w-24">Documents</TableHeaderCell>
                    <TableHeaderCell className="w-24">Criteria</TableHeaderCell>
                    <TableHeaderCell className="w-20"><span className="sr-only">Status</span></TableHeaderCell>
                </TableHeaderRow>
            }>
                {pending ? (
                    <TableBody>
                        {[0, 1, 2].map((row) => (
                            <TableRow key={row} interactive={false}>
                                <TableStickyCell hover={false} bgClassName="bg-transparent" widthClassName={NAME_COL_W}><SkeletonLine className="w-48" /></TableStickyCell>
                                <TableCell className="ml-auto w-36"><SkeletonLine className="w-20" /></TableCell>
                                {PROJECT_LABEL_DIMENSION_KEYS.map((dimension) => (
                                    <TableCell key={dimension} className="w-36"><SkeletonLine className="w-20" /></TableCell>
                                ))}
                                <TableCell className="w-24"><SkeletonLine className="w-8" /></TableCell>
                                <TableCell className="w-24"><SkeletonLine className="w-8" /></TableCell>
                                <TableCell className="w-20" />
                            </TableRow>
                        ))}
                    </TableBody>
                ) : failed ? (
                    <TableEmptyState>
                        <EmptyState
                            icon={<BookOpen aria-hidden="true" />}
                            title="Examples unavailable"
                            description="The demo catalogue could not be reached."
                            tone="error"
                            action={<PillButtonUI tone="white" size="sm" onClick={() => setAttempt((current) => current + 1)}>Try again</PillButtonUI>}
                        />
                    </TableEmptyState>
                ) : page?.tasks.length === 0 ? (
                    <TableEmptyState><p className="text-sm text-gray-600">No examples match these filters.</p></TableEmptyState>
                ) : (
                    <TableBody>
                        {page?.tasks.map((task) => <CatalogueTaskRow key={task.id} task={task} onPreview={() => setPreviewTask(task)} />)}
                    </TableBody>
                )}
            </TableScrollArea>
            {page && page.total > PAGE_SIZE && (
                <div className="flex items-center justify-end gap-3 px-3 py-3 text-sm text-gray-600 md:px-6">
                    <span>{offset + 1}–{Math.min(offset + page.tasks.length, page.total)} of {page.total.toLocaleString()}</span>
                    <PillButtonUI tone="white" size="sm" disabled={offset === 0} onClick={() => setPagination({ filterKey, offset: Math.max(0, offset - PAGE_SIZE) })}>
                        Previous
                    </PillButtonUI>
                    <PillButtonUI tone="white" size="sm" disabled={offset + PAGE_SIZE >= page.total} onClick={() => setPagination({ filterKey, offset: offset + PAGE_SIZE })}>
                        Next
                    </PillButtonUI>
                </div>
            )}
            {previewTask && (
                <CatalogueTaskPreview
                    key={`${previewTask.id}:${previewTask.taskVersion}`}
                    workspace={workspace}
                    task={previewTask}
                    onClose={() => setPreviewTask(null)}
                    onStarted={({ projectId, prompt }) => {
                        const params = new URLSearchParams({ prompt: prompt.id });
                        router.push(`/projects/${projectId}/assistant/chat?${params}`);
                    }}
                />
            )}
        </>
    );
}

function CatalogueTaskRow({ task, onPreview }: { task: DemoCatalogueTask; onPreview: () => void }) {
    const large = isLargeDataRoom(task.documentCount);
    return (
        <TableRow onClick={onPreview}>
            <TableStickyCell widthClassName={NAME_COL_W} className="flex-col items-start justify-center">
                <button type="button" className="max-w-full truncate rounded text-left text-sm font-medium text-gray-950" title={task.title} onClick={(event) => {
                    event.stopPropagation();
                    onPreview();
                }}>
                    {task.title}
                </button>
                {large && <span className="text-xs text-gray-600">Large data room</span>}
            </TableStickyCell>
            <TableCell className="ml-auto w-36">{task.catalogueSource.name}</TableCell>
            {PROJECT_LABEL_DIMENSION_KEYS.map((dimension) => {
                const label = projectLabelValues(task, dimension).join(", ");
                return <TableCell key={dimension} className="w-36" title={label || undefined}>{label || "—"}</TableCell>;
            })}
            <TableCell className="w-24">
                <span>
                    {task.documentCount.toLocaleString()}
                    {large && <span className="block text-xs text-gray-600">{formatBytes(task.totalDocumentBytes)}</span>}
                </span>
            </TableCell>
            <TableCell className="w-24">{task.criteriaCount.toLocaleString()}</TableCell>
            <TableCell className="w-20">
                {task.startedProjectId && (
                    <Link
                        href={`/projects/${task.startedProjectId}`}
                        className="rounded font-medium text-gray-700 underline underline-offset-2"
                        aria-label={`Open started project for ${task.title}`}
                        onClick={(event) => event.stopPropagation()}
                    >
                        Started
                    </Link>
                )}
            </TableCell>
        </TableRow>
    );
}
