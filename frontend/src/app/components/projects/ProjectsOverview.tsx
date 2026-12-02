"use client";

import { SelectionActionsMenu } from "@/app/components/shared/SelectionActionsMenu";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
    getProjectFilterOptions,
    type ProjectFilterOptions,
    updateProject,
    deleteProject,
} from "@/app/lib/mikeApi";
import { deleteTabularReviewsWithConcurrency } from "@/app/lib/deleteTabularReviewsWithConcurrency";
import { restoreOptimisticallyDeletedRows } from "@/app/lib/optimisticRows";
import { useDebouncedValue } from "@/app/hooks/useDebouncedValue";
import {
    usePaginatedProjects,
    type ProjectScope,
} from "@/app/hooks/usePaginatedProjects";
import {
    mergeAccessContacts,
    PermissionDeniedPopup,
    type AccessContact,
} from "@/app/components/popups/PermissionDeniedPopup";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import {
    notifyError,
    notifyPartialFailure,
} from "@/app/lib/userFacingError";
import { useAuth } from "@/app/contexts/AuthContext";
import {
    PERSONAL_WORKSPACE,
    useWorkspaceParam,
} from "@/app/contexts/WorkspaceContext";
import type { Project } from "@/app/components/shared/types";
import { can, roleFrom } from "@/app/lib/permissions";
import { NewProjectModal } from "./NewProjectModal";
import { CatalogueExamples } from "../demoCatalogue/CatalogueExamples";
import { useDemoCatalogueAvailability } from "../demoCatalogue/useDemoCatalogueAvailability";
import { ProjectDetailsModal, type ProjectDetailsValues } from "./ProjectDetailsModal";
import type { ProjectLabelFilters } from "@/app/lib/projectLabelDimensions";
import {
    PROJECT_LABEL_DIMENSIONS,
    PROJECT_LABEL_DIMENSION_KEYS,
    ProjectLabelFilter,
    projectLabelValues,
    type ProjectLabelDimension,
} from "./ProjectGroupingLabels";
import { TableToolbar } from "@/app/components/shared/TableToolbar";
import {
    RowActionMenuItems,
    RowActions,
} from "@/app/components/shared/RowActions";
import { PageHeader } from "@/app/components/shared/PageHeader";
import { PageSheet } from "@/app/components/shared/PageSheet";
import { PAGE_HEADER_TITLE_CLASS } from "@/app/components/shared/pageHeaderStyles";
import { TableLoadMoreRow } from "@/app/components/shared/TableLoadMoreRow";
import {
    ClosedProjectSvgIcon,
    OpenProjectSvgIcon,
} from "@/app/components/shared/FolderSvgIcon";
import {
    TABLE_CHECKBOX_CLASS,
    SkeletonCheckbox,
    SkeletonLine,
    TableBody,
    TableCell,
    TableEmptyState,
    TableFilters,
    TableSortFilter,
    type TableFilterOption,
    TableHeaderCell,
    TableHeaderRow,
    TablePrimaryCell,
    TableRow,
    TableScrollArea,
    rowActionSelectionIds,
    selectedIdsAfterRangeClick,
    selectedIdsAfterShiftClick,
    type TableSortDirection,
    TableStickyCell,
} from "@/app/components/shared/TablePrimitive";
import {
    CreatorLabel,
    CreatorLabelSkeleton,
} from "@/app/components/shared/CreatorLabel";
import {
    PersonFilter,
    localPeople,
    type PersonOption,
} from "@/app/components/shared/PersonFilter";
import { EmptyState } from "@/app/components/ui/empty-state";
import { PillButtonUI } from "@mike/ui";
import { useQueryParamTab } from "@/app/hooks/useQueryParamTab";
import { AccessScopeLabel } from "@/app/components/shared/AccessScopeLabel";
import { useIdSet } from "@/app/hooks/useIdSet";
import { indexById } from "@/app/lib/idCollections";

function formatDate(iso: string) {
    return new Date(iso).toLocaleDateString(undefined, {
        day: "numeric",
        month: "short",
        year: "numeric",
    });
}

/**
 * Who created the row. This is provenance, not permission: what the caller may
 * do here comes from `access_role`, which the overview RPC now returns.
 */
function getProjectCreatorLabel(
    project: Project,
    currentUserId?: string | null,
) {
    if (project.is_owner ?? project.user_id === currentUserId) return "Me";
    return (
        project.owner_display_name?.trim() ||
        project.owner_email?.trim() ||
        "Shared"
    );
}

// Public: open to the whole organization. Private: everything else, whether
// it is its creator's alone or shared with individuals.
type ProjectFilter = "all" | "private" | "public" | "mine" | "shared" | "examples";
type ProjectSortKey = "name" | "cm" | "files" | "chats" | "reviews" | "created";

const ORGANIZATION_PROJECT_FILTERS: { id: ProjectFilter; label: string }[] = [
    { id: "all", label: "All" },
    { id: "private", label: "Private" },
    { id: "public", label: "Public" },
];
const ORGANIZATION_FILTERS_WITH_EXAMPLES: { id: ProjectFilter; label: string }[] = [
    ...ORGANIZATION_PROJECT_FILTERS,
    { id: "examples", label: "Examples" },
];
const PERSONAL_PROJECT_FILTERS: { id: ProjectFilter; label: string }[] = [
    { id: "all", label: "All" },
    { id: "mine", label: "My Projects" },
    { id: "shared", label: "Shared with Me" },
];
const PROJECT_FILTER_SCOPES: Record<Exclude<ProjectFilter, "examples">, ProjectScope> = {
    all: "all",
    public: "public",
    private: "nonpublic",
    mine: "mine",
    shared: "shared",
};
const ACCESS_FILTER_OPTIONS: TableFilterOption<"public" | "private">[] = [
    { value: "public", label: "Public" },
    { value: "private", label: "Private" },
];
const NO_LABEL_FILTERS: ProjectLabelFilters = {};
const EMPTY_FILTER_OPTIONS: ProjectFilterOptions = { practices: [], owners: [] };

function ProjectLabelCell({ project, dimension }: {
    project: Project;
    dimension: ProjectLabelDimension;
}) {
    const text = projectLabelValues(project, dimension).join(", ");
    return (
        <TableCell className="w-36">
            {text ? (
                <span title={text}>{text}</span>
            ) : (
                <span className="text-gray-300">—</span>
            )}
        </TableCell>
    );
}

export function ProjectsOverview() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const [modalOpen, setModalOpen] = useState(false);
    const [detailsProject, setDetailsProject] = useState<Project | null>(null);
    const workspace = useWorkspaceParam();
    const catalogue = useDemoCatalogueAvailability();
    const isPersonalWorkspace = workspace === PERSONAL_WORKSPACE;
    const projectFilters = isPersonalWorkspace
        ? PERSONAL_PROJECT_FILTERS
        : catalogue.enabled ? ORGANIZATION_FILTERS_WITH_EXAMPLES : ORGANIZATION_PROJECT_FILTERS;
    const [activeFilter, setActiveFilter] = useQueryParamTab(
        projectFilters.map((filter) => filter.id),
        "all",
        false,
        !catalogue.loading,
    );
    const showingExamples = activeFilter === "examples" && !!catalogue.workspace;
    const [labelFilterState, setLabelFilterState] = useState<{
        workspace: string | undefined;
        values: typeof NO_LABEL_FILTERS;
    }>();
    const labelFilters = labelFilterState && labelFilterState.workspace === workspace
        ? labelFilterState.values
        : NO_LABEL_FILTERS;
    const [ownerFilter, setOwnerFilter] = useState<string | null>(null);
    const [sort, setSort] = useState<{
        key: ProjectSortKey;
        direction: TableSortDirection;
    } | null>(null);
    const [actionsOpen, setActionsOpen] = useState(false);
    const [search, setSearch] = useState("");
    const [exampleSearchState, setExampleSearchState] = useState<{ workspace: string | null; query: string }>();
    const exampleSearch = exampleSearchState?.workspace === catalogue.workspace ? exampleSearchState.query : "";
    /**
     * A refusal, together with the people who could lift it. Naming somebody
     * is the whole point of the popup, and it can only do that if the surface
     * raising the refusal hands over the row's `admin_contacts` — which the
     * projects overview RPC returns on every row.
     */
    const [ownerOnlyAction, setOwnerOnlyAction] = useState<{
        action: string;
        contacts?: AccessContact[] | null;
    } | null>(null);
    const [selectionCameFromSelectAll, setSelectionCameFromSelectAll] =
        useState(false);
    const [confirmDeleteAllOpen, setConfirmDeleteAllOpen] = useState(false);
    const [filterOptionState, setFilterOptionState] = useState<{
        workspace: string | undefined;
        values: ProjectFilterOptions;
    }>();
    const filterOptions = filterOptionState && filterOptionState.workspace === workspace
        ? filterOptionState.values
        : EMPTY_FILTER_OPTIONS;
    const [filterOptionsAttempt, setFilterOptionsAttempt] = useState(0);
    const rowSelectionAnchorIdRef = useRef<string | null>(null);
    const { user, isAuthenticated, authLoading } = useAuth();
    const previewEmptyStates = searchParams.get("emptyStates") === "1";
    const debouncedSearch = useDebouncedValue(search, 250);
    const debouncedExampleSearch = useDebouncedValue(exampleSearch, 250);

    const {
        projects,
        setProjects,
        loading,
        loadingMore,
        hasMore,
        error: loadErrorObj,
        loadMoreError,
        loadMore,
        retry,
        selectedProjectIds: selectedIds,
        setSelectedProjectIds: setSelectedIds,
        selectAllMatching,
        getProjectOwnerId,
    } = usePaginatedProjects({
        search: debouncedSearch,
        selectionKey: search,
        scope: activeFilter === "examples" ? "all" : PROJECT_FILTER_SCOPES[activeFilter],
        labelFilters,
        ownerUserIdFilter: ownerFilter,
        sort,
    });
    const selectedIdSet = useIdSet(selectedIds);
    const loadError = loadErrorObj ? "Could not load projects." : null;
    const effectiveLoading = loading && !previewEmptyStates;
    const visibleProjects = useMemo(
        () => (previewEmptyStates ? [] : projects),
        [previewEmptyStates, projects],
    );

    useEffect(() => {
        if (authLoading || !isAuthenticated) return;
        const controller = new AbortController();
        getProjectFilterOptions(controller.signal, workspace)
            .then((data) => {
                if (!controller.signal.aborted) {
                    setFilterOptionState({ workspace, values: data });
                }
            })
            .catch((error) => {
                if (controller.signal.aborted) return;
                // "All Practices" with nothing under it reads as "nobody has
                // set a practice", so the empty dropdown is explained rather
                // than left to be misread.
                notifyError(error, {
                    action: "load the project filters",
                    dedupeKey: "projects-filter-options",
                    onRetry: () =>
                        setFilterOptionsAttempt((attempt) => attempt + 1),
                });
            });
        return () => {
            controller.abort();
        };
    }, [authLoading, filterOptionsAttempt, isAuthenticated, workspace]);


    const hasLabelFilter = Object.values(labelFilters).some(Boolean);
    const ownerPeople = useMemo<PersonOption[]>(
        () =>
            filterOptions.owners.map((owner) => ({
                user_id: owner.value,
                display_name: owner.display_name ?? owner.label,
                email: owner.email ?? null,
                profile_photo: owner.profile_photo ?? null,
            })),
        [filterOptions.owners],
    );

    const allSelected =
        visibleProjects.length > 0 &&
        visibleProjects.every((p) => selectedIdSet.has(p.id));
    const someSelected =
        !allSelected && visibleProjects.some((p) => selectedIdSet.has(p.id));

    function toggleAll() {
        rowSelectionAnchorIdRef.current = null;
        if (allSelected) {
            setSelectedIds([]);
            setSelectionCameFromSelectAll(false);
        } else {
            setSelectionCameFromSelectAll(true);
            void selectAllMatching();
        }
    }

    function toggleOne(id: string) {
        rowSelectionAnchorIdRef.current = id;
        setSelectedIds((prev) =>
            prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
        );
    }

    function clearSelection() {
        rowSelectionAnchorIdRef.current = null;
        setSelectedIds([]);
        setSelectionCameFromSelectAll(false);
        setConfirmDeleteAllOpen(false);
        setActionsOpen(false);
    }

    function handleLabelFilterChange(
        dimension: ProjectLabelDimension,
        value: string | null,
    ) {
        setLabelFilterState({ workspace, values: { ...labelFilters, [dimension]: value } });
        clearSelection();
    }

    function handleOwnerFilterChange(value: string | null) {
        setOwnerFilter(value);
        clearSelection();
    }

    function handleSortChange(
        key: ProjectSortKey,
        direction: TableSortDirection | null,
    ) {
        setSort(direction ? { key, direction } : null);
        clearSelection();
    }

    const nameSortDirection = sort?.key === "name" ? sort.direction : null;
    const cmSortDirection = sort?.key === "cm" ? sort.direction : null;
    const filesSortDirection = sort?.key === "files" ? sort.direction : null;
    const chatsSortDirection = sort?.key === "chats" ? sort.direction : null;
    const reviewsSortDirection =
        sort?.key === "reviews" ? sort.direction : null;
    const createdSortDirection =
        sort?.key === "created" ? sort.direction : null;
    const nameFilterButton = (
        <TableSortFilter
            label="Sort by project name"
            value={nameSortDirection}
            align="right"
            onChange={(direction) => handleSortChange("name", direction)}
        />
    );
    const accessFilterButton = !isPersonalWorkspace && (
        <TableFilters
            label="Filter by access"
            value={
                activeFilter === "public" || activeFilter === "private"
                    ? activeFilter
                    : null
            }
            allLabel="All Access"
            widthClassName="w-40"
            options={ACCESS_FILTER_OPTIONS}
            onChange={(value) => {
                setActiveFilter(value ?? "all");
                clearSelection();
            }}
        />
    );
    const cmFilterButton = (
        <TableSortFilter
            label="Sort by CM"
            value={cmSortDirection}
            onChange={(direction) => handleSortChange("cm", direction)}
        />
    );
    const ownerFilterButton = (
        <PersonFilter
            label="Filter by creator"
            selectedTitle={(name) => `Created by ${name}`}
            value={
                ownerPeople.find((person) => person.user_id === ownerFilter) ??
                null
            }
            onChange={(person) =>
                handleOwnerFilterChange(person?.user_id ?? null)
            }
            loadPeople={localPeople(ownerPeople)}
        />
    );
    const filesFilterButton = (
        <TableSortFilter
            label="Sort by files"
            value={filesSortDirection}
            onChange={(direction) => handleSortChange("files", direction)}
        />
    );
    const chatsFilterButton = (
        <TableSortFilter
            label="Sort by chats"
            value={chatsSortDirection}
            onChange={(direction) => handleSortChange("chats", direction)}
        />
    );
    const reviewsFilterButton = (
        <TableSortFilter
            label="Sort by tabular reviews"
            value={reviewsSortDirection}
            onChange={(direction) => handleSortChange("reviews", direction)}
        />
    );
    const createdFilterButton = (
        <TableSortFilter
            label="Sort by created date"
            value={createdSortDirection}
            onChange={(direction) => handleSortChange("created", direction)}
        />
    );

    async function handleProjectDetailsSave(values: ProjectDetailsValues) {
        if (!detailsProject) return;
        // The list rows carry the caller's merged access_role, so an
        // organization admin editing a colleague's matter is no longer
        // mistaken for an outsider just because they did not create it.
        if (!can(roleFrom(detailsProject), "access.manage")) {
            setOwnerOnlyAction({
                action: "edit project details",
                contacts: detailsProject.admin_contacts,
            });
            return;
        }
        const name = values.name.trim();
        const cmNumber = values.cmNumber.trim();
        if (!name) return;
        const updated = await updateProject(detailsProject.id, {
            name,
            cm_number: cmNumber,
            ...(values.labels ? { labels: values.labels } : {}),
        });
        setProjects((prev) =>
            prev.map((project) =>
                project.id === updated.id
                    ? { ...project, ...updated }
                    : project,
            ),
        );
        setDetailsProject((current) =>
            current?.id === updated.id ? { ...current, ...updated } : current,
        );
        if (values.labels || updated.practice !== detailsProject.practice) {
            setFilterOptionsAttempt((attempt) => attempt + 1);
            if (hasLabelFilter) {
                clearSelection();
                retry();
            }
        }
    }

    /**
     * Deletes a set of rows optimistically. Rows the server refuses come
     * back, stay selected, and are named in one notice whose Retry re-runs
     * only them — a bulk delete that half-worked must not read as a success.
     */
    async function deleteProjectRows(ids: string[]) {
        if (ids.length === 0) return;
        const snapshot = projects;
        setSelectedIds([]);
        const deletingIds = new Set(ids);
        setProjects((current) =>
            current.filter((project) => !deletingIds.has(project.id)),
        );
        const { failedIds } = await deleteTabularReviewsWithConcurrency(
            ids,
            deleteProject,
        );
        if (failedIds.length === 0) return;
        setProjects((current) =>
            restoreOptimisticallyDeletedRows(current, snapshot, failedIds),
        );
        setSelectedIds(failedIds);
        const failedIdSet = new Set(failedIds);
        const failedNames = snapshot
            .filter((project) => failedIdSet.has(project.id))
            .map((project) => project.name);
        const named = failedNames.length
            ? ` (${failedNames.slice(0, 3).join(", ")}${
                  failedNames.length > 3
                      ? ` and ${failedNames.length - 3} more`
                      : ""
              })`
            : "";
        notifyPartialFailure(
            `${failedIds.length} of ${ids.length} projects couldn't be deleted${named}. They are back in the list and still selected.`,
            {
                action: `delete ${failedIds.length} project${
                    failedIds.length === 1 ? "" : "s"
                }`,
                dedupeKey: "projects-bulk-delete",
                onRetry: () => void deleteProjectRows(failedIds),
            },
        );
    }

    function requestDeleteSelected() {
        setActionsOpen(false);
        if (selectionCameFromSelectAll) {
            setConfirmDeleteAllOpen(true);
            return;
        }
        void handleDeleteSelected();
    }

    async function handleDeleteProjectRow(project: Project) {
        const snapshot = projects;
        setProjects((current) =>
            current.filter((candidate) => candidate.id !== project.id),
        );
        try {
            await deleteProject(project.id);
        } catch (error) {
            setProjects((current) =>
                restoreOptimisticallyDeletedRows(current, snapshot, [
                    project.id,
                ]),
            );
            // The row action calls this without awaiting, so rethrowing would
            // only produce an unhandled rejection and a row that reappears
            // with no explanation. The row is back, so deleting again is
            // exactly the action that just failed.
            notifyError(error, {
                action: `delete “${project.name}”`,
                dedupeKey: `project-delete:${project.id}`,
                onRetry: () => void handleDeleteProjectRow(project),
                supportNote: `Project: ${project.name} (${project.id})`,
            });
        }
    }

    async function handleDeleteSelected() {
        const ids = [...selectedIds];
        setActionsOpen(false);
        setConfirmDeleteAllOpen(false);
        setSelectionCameFromSelectAll(false);
        // Deleting a project needs container.delete, i.e. project admin. The
        // per-row control is already hidden for rows the caller cannot
        // delete, but the bulk action can still pick them up if a user
        // toggled them across filters — or if select-all-matching pulled in
        // ids that were never paged in, which is why creator identity is the
        // fallback when the row itself is not loaded.
        const projectById = indexById(projects);
        const roleById = new Map(
            projects.map((p) => [p.id, roleFrom(p)] as const),
        );
        const deletable = ids.filter((id) => {
            const role = roleById.get(id);
            if (role) return can(role, "container.delete");
            // Unloaded row: creator identity is all we have, and it has to
            // MATCH. `!creatorId ||` treated "we don't know who created this"
            // as permission to delete it, which is the one answer an unknown
            // must never produce — select-all-matching is exactly the path
            // that hands back ids whose rows were never paged in. A row we
            // cannot vouch for is skipped and counted as blocked, so the user
            // is told rather than silently having it dropped.
            const creatorId = getProjectOwnerId(id);
            return !!creatorId && !!user?.id && creatorId === user.id;
        });
        const blocked = ids.length - deletable.length;
        const deletableIds = new Set(deletable);
        // Unchanged from before this action was extracted: the whole
        // selection is cleared even when every row was refused.
        setSelectedIds([]);
        await deleteProjectRows(deletable);
        if (blocked > 0) {
            // Several rows were refused, so offer the union of their admins
            // rather than a refusal that names nobody.
            const blockedContacts = mergeAccessContacts(
                ids
                    .filter((id) => !deletableIds.has(id))
                    .map((id) => projectById.get(id))
                    .map((project) => project?.admin_contacts),
            );
            setOwnerOnlyAction({
                action: `delete ${blocked} of the selected projects — only a project owner can delete a project`,
                contacts: blockedContacts,
            });
        }
    }

    function renderProjectActions(
        project: Project | undefined,
        close?: () => void,
    ) {
        const actionIds = project
            ? rowActionSelectionIds(project.id, selectedIds)
            : selectedIds;
        const appliesToSelection = actionIds.length > 1;
        const canManage = project ? can(roleFrom(project), "access.manage") : false;
        return (
            <RowActionMenuItems
                onClose={close}
                onView={
                    appliesToSelection || !project
                        ? undefined
                        : () => router.push(`/projects/${project!.id}`)
                }
                viewLabel="Open"
                onEditDetails={
                    appliesToSelection || !canManage
                        ? undefined
                        : () => {
                              setDetailsProject(project!);
                          }
                }
                onDelete={
                    appliesToSelection || !project
                        ? requestDeleteSelected
                        : canManage
                          ? () => handleDeleteProjectRow(project!)
                          : undefined
                }
                deleteLabel={
                    appliesToSelection
                        ? `Delete ${actionIds.length} projects`
                        : undefined
                }
            />
        );
    }

    const toolbarActions =
        selectedIds.length > 0 ? (
            <SelectionActionsMenu
                open={actionsOpen}
                onOpenChange={setActionsOpen}
                renderItems={(close) => renderProjectActions(projects.find((project) => project.id === selectedIds[0]), close)}
            />
        ) : undefined;

    return (
        <PageSheet>
            {/* Page header */}
            <PageHeader
                loading={!showingExamples && loading}
                actions={[
                    {
                        type: "search",
                        value: showingExamples ? exampleSearch : search,
                        onChange: showingExamples
                            ? (query) => setExampleSearchState({ workspace: catalogue.workspace, query })
                            : setSearch,
                        placeholder: showingExamples ? "Search examples…" : "Search projects…",
                    },
                    ...(!showingExamples ? [{
                        type: "new" as const,
                        onClick: () => setModalOpen(true),
                        title: "New project",
                    }] : []),
                ]}
            >
                <h1 className={`${PAGE_HEADER_TITLE_CLASS} text-gray-900`}>
                    Projects
                </h1>
            </PageHeader>

            <TableToolbar
                items={projectFilters}
                active={activeFilter}
                onChange={(nextFilter) => {
                    setActiveFilter(nextFilter);
                    clearSelection();
                }}
                actions={showingExamples ? undefined : toolbarActions}
            />

            {/* Table */}
            {showingExamples && catalogue.workspace ? (
                <CatalogueExamples key={catalogue.workspace} workspace={catalogue.workspace} search={debouncedExampleSearch} />
            ) : <TableScrollArea
                onScroll={(event) => {
                    if (loading || loadingMore || !hasMore) return;
                    const el = event.currentTarget;
                    const distanceToBottom =
                        el.scrollHeight - el.scrollTop - el.clientHeight;
                    if (distanceToBottom < 200) void loadMore();
                }}
                header={
                    <TableHeaderRow>
                        <TableStickyCell header>
                            {effectiveLoading ? (
                                <SkeletonCheckbox />
                            ) : (
                                <input
                                    type="checkbox"
                                    checked={allSelected}
                                    ref={(el) => {
                                        if (el) el.indeterminate = someSelected;
                                    }}
                                    onChange={toggleAll}
                                    className={TABLE_CHECKBOX_CLASS}
                                    aria-label="Select all projects"
                                />
                            )}
                            <span className="mr-1">Name</span>
                            {!loading && nameFilterButton}
                        </TableStickyCell>
                        <TableHeaderCell className="ml-auto w-32">
                            <span className="mr-1">Access</span>
                            {!loading && accessFilterButton}
                        </TableHeaderCell>
                        <TableHeaderCell className="w-32">
                            <div className="flex items-center gap-1">
                                <span>CM</span>
                                {!loading && cmFilterButton}
                            </div>
                        </TableHeaderCell>
                        {PROJECT_LABEL_DIMENSION_KEYS.map((dimension) => (
                            <TableHeaderCell className="w-36 gap-1" key={dimension}>
                                <span>{PROJECT_LABEL_DIMENSIONS[dimension].name}</span>
                                {!loading && (
                                    <ProjectLabelFilter
                                        dimension={dimension}
                                        value={labelFilters[dimension] ?? null}
                                        values={dimension === "practice_area"
                                            ? filterOptions.practices
                                            : filterOptions.label_options?.[dimension] ?? []}
                                        onChange={(value) => handleLabelFilterChange(dimension, value)}
                                    />
                                )}
                            </TableHeaderCell>
                        ))}
                        <TableHeaderCell className="w-32">
                            <div className="flex items-center gap-1">
                                <span>Creator</span>
                                {!loading && ownerFilterButton}
                            </div>
                        </TableHeaderCell>
                        <TableHeaderCell className="w-24">
                            <div className="flex items-center gap-1">
                                <span>Files</span>
                                {!loading && filesFilterButton}
                            </div>
                        </TableHeaderCell>
                        <TableHeaderCell className="w-24">
                            <div className="flex items-center gap-1">
                                <span>Chats</span>
                                {!loading && chatsFilterButton}
                            </div>
                        </TableHeaderCell>
                        <TableHeaderCell className="w-36">
                            <div className="flex items-center gap-1">
                                <span>Tabular Reviews</span>
                                {!loading && reviewsFilterButton}
                            </div>
                        </TableHeaderCell>
                        <TableHeaderCell className="w-32">
                            <div className="flex items-center gap-1">
                                <span>Created</span>
                                {!loading && createdFilterButton}
                            </div>
                        </TableHeaderCell>
                        <TableHeaderCell className="w-8" />
                    </TableHeaderRow>
                }
            >
                {effectiveLoading ? (
                    <TableBody>
                        {[1, 2, 3].map((i) => (
                            <TableRow key={i} interactive={false}>
                                <TableStickyCell
                                    hover={false}
                                    bgClassName="bg-transparent"
                                >
                                    <SkeletonCheckbox />
                                    <div className="mr-2 h-4 w-4 shrink-0 rounded bg-gray-100 animate-pulse" />
                                    <SkeletonLine className="h-3.5 w-48" />
                                </TableStickyCell>
                                <TableCell className="ml-auto w-32">
                                    <SkeletonLine className="w-16" />
                                </TableCell>
                                <TableCell className="w-32">
                                    <SkeletonLine className="w-20" />
                                </TableCell>
                                {PROJECT_LABEL_DIMENSION_KEYS.map((dimension) => (
                                    <TableCell className="w-36" key={dimension}>
                                        <SkeletonLine className="w-20" />
                                    </TableCell>
                                ))}
                                <TableCell className="w-32">
                                    <CreatorLabelSkeleton className="w-16" />
                                </TableCell>
                                <TableCell className="w-24">
                                    <SkeletonLine className="w-8" />
                                </TableCell>
                                <TableCell className="w-24">
                                    <SkeletonLine className="w-8" />
                                </TableCell>
                                <TableCell className="w-36">
                                    <SkeletonLine className="w-8" />
                                </TableCell>
                                <TableCell className="w-32">
                                    <SkeletonLine className="w-20" />
                                </TableCell>
                                <TableCell className="w-8" />
                            </TableRow>
                        ))}
                    </TableBody>
                ) : loadError ? (
                    <TableEmptyState>
                        <EmptyState
                            icon={<OpenProjectSvgIcon />}
                            title="Projects"
                            description={loadError}
                            tone="error"
                            action={
                                <PillButtonUI
                                    tone="black"
                                    size="sm"
                                    onClick={retry}
                                >
                                    Try again
                                </PillButtonUI>
                            }
                        />
                    </TableEmptyState>
                ) : visibleProjects.length === 0 ? (
                    <TableEmptyState>
                        {hasLabelFilter ? (
                            <p className="text-sm text-gray-400">No projects match these grouping labels.</p>
                        ) : activeFilter === "public" || activeFilter === "shared" ? (
                            <p className="text-sm text-gray-400">
                                {activeFilter === "public"
                                    ? "No public projects"
                                    : "No projects shared with you"}
                            </p>
                        ) : (
                            <EmptyState
                                icon={<OpenProjectSvgIcon />}
                                title="Projects"
                                description="Upload documents into projects and to commence chats and tabular reviews with them."
                                action={
                                    <PillButtonUI
                                        tone="black"
                                        size="sm"
                                        onClick={() => setModalOpen(true)}
                                    >
                                        Create
                                    </PillButtonUI>
                                }
                            />
                        )}
                    </TableEmptyState>
                ) : (
                    <TableBody>
                        {visibleProjects.map((project) => {
                            // The list rows carry the caller's merged
                            // access_role, so an organization admin editing a
                            // colleague's matter is no longer mistaken for an
                            // outsider just because they did not create it.
                            const canManage = can(
                                roleFrom(project),
                                "access.manage",
                            );
                            return (
                                <TableRow
                                    key={project.id}
                                    selected={selectedIdSet.has(project.id)}
                                    rightClickDropdown={(close) => renderProjectActions(project, close)}
                                    onClick={(event) => {
                                        if (event.shiftKey) {
                                            event.preventDefault();
                                            const anchorId =
                                                rowSelectionAnchorIdRef.current;
                                            setSelectionCameFromSelectAll(
                                                false,
                                            );
                                            setSelectedIds((current) =>
                                                selectedIdsAfterRangeClick(
                                                    project.id,
                                                    visibleProjects.map(
                                                        (visibleProject) =>
                                                            visibleProject.id,
                                                    ),
                                                    current,
                                                    anchorId,
                                                ),
                                            );
                                            rowSelectionAnchorIdRef.current =
                                                project.id;
                                            return;
                                        }
                                        if (event.ctrlKey || event.metaKey) {
                                            event.preventDefault();
                                            setSelectionCameFromSelectAll(
                                                false,
                                            );
                                            setSelectedIds((current) =>
                                                selectedIdsAfterShiftClick(
                                                    project.id,
                                                    current,
                                                ),
                                            );
                                            rowSelectionAnchorIdRef.current =
                                                project.id;
                                            return;
                                        }
                                        router.push(`/projects/${project.id}`);
                                    }}
                                >
                                    {/* Project Name */}
                                    <TablePrimaryCell
                                        selected={selectedIdSet.has(project.id)}
                                        onSelectionChange={() =>
                                            toggleOne(project.id)
                                        }
                                        checkboxTitle={`Select ${project.name}`}
                                    >
                                        <ClosedProjectSvgIcon className="mr-2 h-4 w-4 shrink-0" />
                                        <span className="min-w-0 flex-1 truncate text-xs text-gray-800">
                                            {project.name}
                                        </span>
                                    </TablePrimaryCell>

                                    <TableCell className="ml-auto w-32">
                                        <AccessScopeLabel
                                            scope={
                                                project.access_scope ??
                                                (project.org_id
                                                    ? "organization"
                                                    : project.is_owner === false
                                                      ? "shared"
                                                      : "private")
                                            }
                                            organizationName={
                                                project.organization_name
                                            }
                                            directGrantCount={
                                                project.direct_grant_count
                                            }
                                        />
                                    </TableCell>
                                    <TableCell className="w-32">
                                        {project.cm_number ?? (
                                            <span className="text-gray-300">
                                                —
                                            </span>
                                        )}
                                    </TableCell>
                                    {PROJECT_LABEL_DIMENSION_KEYS.map((dimension) => (
                                        <ProjectLabelCell project={project} dimension={dimension} key={dimension} />
                                    ))}
                                    <TableCell className="w-32">
                                        <CreatorLabel
                                            label={getProjectCreatorLabel(
                                                project,
                                                user?.id,
                                            )}
                                            photo={project.owner_profile_photo}
                                            name={project.owner_display_name}
                                            email={project.owner_email}
                                        />
                                    </TableCell>
                                    <TableCell className="w-24">
                                        {project.document_count ?? 0}
                                    </TableCell>
                                    <TableCell className="w-24">
                                        {project.chat_count ?? 0}
                                    </TableCell>
                                    <TableCell className="w-36">
                                        {project.review_count ?? 0}
                                    </TableCell>
                                    <TableCell className="w-32">
                                        {formatDate(project.created_at)}
                                    </TableCell>

                                    <div
                                        className="w-8 shrink-0 flex justify-end"
                                        onClick={(e) => e.stopPropagation()}
                                    >
                                        <RowActions
                                            onView={() =>
                                                router.push(
                                                    `/projects/${project.id}`,
                                                )
                                            }
                                            viewLabel="Open"
                                            onEditDetails={
                                                canManage
                                                    ? () => {
                                                          setDetailsProject(
                                                              project,
                                                          );
                                                      }
                                                    : undefined
                                            }
                                            onDelete={
                                                canManage
                                                    ? () =>
                                                          handleDeleteProjectRow(
                                                              project,
                                                          )
                                                    : undefined
                                            }
                                        />
                                    </div>
                                </TableRow>
                            );
                        })}
                    </TableBody>
                )}
                <TableLoadMoreRow
                    loading={effectiveLoading}
                    hasMore={hasMore}
                    itemCount={visibleProjects.length}
                    loadingMore={loadingMore}
                    hasError={!!loadMoreError}
                    onLoadMore={() => void loadMore()}
                />
            </TableScrollArea>}

            <NewProjectModal
                open={modalOpen}
                onClose={(createdWithoutHandover) => {
                    setModalOpen(false);
                    // A project created behind a failed grant or upload never
                    // arrived through onCreated: refetch so it is on the list
                    // the user lands back on, not only after a reload.
                    if (createdWithoutHandover) retry();
                }}
                onCreated={(p) => {
                    setProjects((prev) => [p, ...prev]);
                    router.push(`/projects/${p.id}`);
                }}
            />

            <ProjectDetailsModal
                open={!!detailsProject}
                project={detailsProject}
                canEdit={
                    !!detailsProject &&
                    can(roleFrom(detailsProject), "access.manage")
                }
                onClose={() => setDetailsProject(null)}
                onSave={handleProjectDetailsSave}
            />

            <PermissionDeniedPopup
                open={!!ownerOnlyAction}
                action={ownerOnlyAction?.action}
                contacts={ownerOnlyAction?.contacts}
                onClose={() => setOwnerOnlyAction(null)}
            />
            <ConfirmPopup
                open={confirmDeleteAllOpen && selectedIds.length > 0}
                title="Delete all selected projects?"
                message={`This will permanently delete every selected project you administer, including selected projects not currently shown. Every file within those projects will also be deleted. Projects you cannot delete will be skipped. ${selectedIds.length} projects are selected.`}
                confirmLabel="Delete"
                confirmVariant="danger"
                onCancel={() => setConfirmDeleteAllOpen(false)}
                onConfirm={() => void handleDeleteSelected()}
            />
        </PageSheet>
    );
}
