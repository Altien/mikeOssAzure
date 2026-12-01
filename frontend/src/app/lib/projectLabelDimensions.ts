export const PROJECT_LABEL_DIMENSIONS = {
    practice_area: { name: "Practice area", allLabel: "All practice areas", queryKey: "practice" },
    jurisdiction: { name: "Jurisdiction", allLabel: "All jurisdictions", queryKey: "jurisdiction" },
    work_type: { name: "Work type", allLabel: "All work types", queryKey: "work_type" },
};

export type ProjectLabelDimension = keyof typeof PROJECT_LABEL_DIMENSIONS;
export type ProjectLabelFilters = Partial<Record<ProjectLabelDimension, string | null>>;
export const PROJECT_LABEL_DIMENSION_KEYS = Object.keys(
    PROJECT_LABEL_DIMENSIONS,
) as ProjectLabelDimension[];
